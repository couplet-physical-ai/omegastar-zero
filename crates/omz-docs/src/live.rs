//! Live editing: `GET /api/v1/docs/pages/{id}/live` upgrades to the page's y-websocket room.
//! A session cookie works only from the server's own origin; `Authorization: Bearer` works from anywhere.
//! Bearer covers sessions and API keys.
//! Every open socket is re-checked on a sweep: credential gone → 4401, no view → 4403, another level → 4409.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use omz_core::{Actor, AppState, Error, Result, settings};
use tokio::sync::watch;
use uuid::Uuid;

use crate::caller::{Caller, Level, Origin};
use crate::catchup;
use crate::db::acl;
use crate::hub;
use crate::room::store::{DocRoom, DocsStore};
use crate::room::ws::{Identity, MAX_MESSAGE_BYTES, Peer, SocketQuery, close, held_off, serve};
use crate::room::{Author, FLUSH_WAIT, Rooms};
use futures_util::future;
use std::fmt;
use std::result;
use tokio::time;

/// Every open socket is re-checked this often (the safety net for changes with no event, People changes included).
pub const SWEEP_EVERY: Duration = Duration::from_secs(30);
/// An access change waits this long at most for what the old right accepted to be stored.
pub const ACCESS_FLUSH_WAIT: Duration = Duration::from_secs(5);
/// Sockets one principal may hold on one page, and sockets on one page.
pub const MAX_SOCKETS_PER_PERSON_PAGE: usize = 16;
pub const MAX_SOCKETS_PER_PAGE: usize = 500;
/// How long [`stop`] waits for every room to store what it accepted.
pub const STOP_FLUSH_WAIT: Duration = Duration::from_secs(5);
/// The request headers that carry a credential, kept per socket to re-authenticate it.
const AUTH_HEADERS: [header::HeaderName; 2] = [header::AUTHORIZATION, header::COOKIE];

/// The live state of one server: the rooms, the open sockets and the shutdown signal.
pub struct Live {
    rooms: OnceLock<Arc<Rooms<DocsStore>>>,
    peers: Mutex<HashMap<Uuid, (Uuid, LivePeer)>>,
    closing: watch::Sender<bool>,
    sweeping: AtomicBool,
    sweep_ms: AtomicU64,
}

impl fmt::Debug for Live {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Live").finish_non_exhaustive()
    }
}

impl Default for Live {
    fn default() -> Self {
        Self {
            rooms: OnceLock::new(),
            peers: Mutex::default(),
            closing: watch::Sender::new(false),
            sweeping: AtomicBool::new(false),
            sweep_ms: AtomicU64::new(millis(SWEEP_EVERY)),
        }
    }
}

fn millis(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The live state of `state`, made on first use.
pub fn live(state: &AppState) -> Arc<Live> {
    state.extension(Live::default)
}

/// The page rooms of `state` (they need the database).
pub fn rooms(state: &AppState) -> Result<Arc<Rooms<DocsStore>>> {
    let live = live(state);
    if let Some(rooms) = live.rooms.get() {
        return Ok(Arc::clone(rooms));
    }
    let pool = state.db()?.pool().clone();
    Ok(Arc::clone(
        live.rooms.get_or_init(|| Rooms::new(DocsStore::new(pool))),
    ))
}

/// The room of page `id`.
pub fn room(state: &AppState, id: Uuid) -> Result<Arc<DocRoom>> {
    Ok(rooms(state)?.get(id))
}

impl Live {
    /// Sockets open now.
    pub fn sockets(&self) -> usize {
        lock(&self.peers).len()
    }

    /// How often the sweep re-checks every socket (tests shorten it).
    pub fn set_sweep_every(&self, every: Duration) {
        self.sweep_ms.store(millis(every).max(1), Ordering::Release);
    }

    fn sweep_every(&self) -> Duration {
        Duration::from_millis(self.sweep_ms.load(Ordering::Acquire))
    }

    fn register(self: &Arc<Self>, page: Uuid, peer: LivePeer) -> Result<Registration> {
        let mut peers = lock(&self.peers);
        let on_page = peers.values().filter(|(p, _)| *p == page);
        let (mut all, mut mine) = (0, 0);
        for (_, other) in on_page {
            all += 1;
            mine += usize::from(other.who == peer.who);
        }
        if all >= MAX_SOCKETS_PER_PAGE || mine >= MAX_SOCKETS_PER_PERSON_PAGE {
            return Err(too_many_sockets());
        }
        let conn = peer.conn;
        peers.insert(conn, (page, peer));
        Ok(Registration {
            live: Arc::clone(self),
            conn,
        })
    }

    fn peers_where(&self, keep: impl Fn(&Uuid, &LivePeer) -> bool) -> Vec<(Uuid, LivePeer)> {
        lock(&self.peers)
            .values()
            .filter(|(page, p)| keep(page, p))
            .cloned()
            .collect()
    }
}

/// Unregisters a socket however its task ends.
struct Registration {
    live: Arc<Live>,
    conn: Uuid,
}

impl Drop for Registration {
    fn drop(&mut self) {
        lock(&self.live.peers).remove(&self.conn);
    }
}

/// One open socket: who it is, how it authenticated, and its level when last checked.
#[derive(Clone)]
struct LivePeer {
    conn: Uuid,
    actor: Actor,
    who: Uuid,
    cred: HeaderMap,
    origin: Origin,
    level: Level,
    writable: Arc<AtomicBool>,
}

fn too_many_sockets() -> Error {
    Error::Domain {
        status: StatusCode::TOO_MANY_REQUESTS,
        code: "docs_too_many_sockets",
        message: "too many live connections to this page".into(),
        hint: "Close other tabs on this page, then retry.",
    }
}

fn bad_origin() -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "docs_bad_origin",
        message: "a session WebSocket must come from this server's own pages".into(),
        hint: "Send Authorization: Bearer <session or key> from apps (the desktop relay); cookies only work same-origin.",
    }
}

/// The routes of live editing.
pub fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/live", get(upgrade))
        .with_state(state)
}

#[expect(
    clippy::too_many_arguments,
    reason = "ported verbatim from Folio; each argument is a distinct room input"
)]
async fn upgrade(
    State(st): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Query(q): Query<SocketQuery>,
    ws: result::Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response> {
    check_origin(&st, &headers).await?;
    let origin = Origin::Direct;
    let c = Caller::resolve(&st, &actor, origin).await?;
    c.read()?;
    let level = acl::page(&st, &c, id).await?.level;
    let ws = ws.map_err(|rejection| Error::BadRequest {
        code: "docs_not_websocket",
        message: format!("expected a WebSocket upgrade: {rejection}"),
    })?;
    let room = room(&st, id)?;
    drop(room.read().await?);
    if let Some(reason) = room.held() {
        return Ok(held_off(&reason));
    }
    let live = live(&st);
    let peer = LivePeer {
        conn: Uuid::now_v7(),
        who: c.person_id(),
        actor,
        cred: credential(&headers),
        origin,
        level,
        writable: Arc::new(AtomicBool::new(level >= Level::Edit)),
    };
    let reg = live.register(id, peer.clone())?;
    let author = author(&c);
    let identity = Some(Identity {
        id: c.person_id().to_string(),
        agent: None,
    });
    let p = Peer {
        room,
        person: peer.conn,
        author,
        closing: live.closing.subscribe(),
        writable: Arc::clone(&peer.writable),
        identity,
        ack: q.wants_ack(),
    };
    ensure_sweep(&st);
    let ws = ws
        .max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES);
    Ok(ws
        .on_upgrade(move |socket| async move {
            let _reg = reg;
            serve(p, socket).await;
        })
        .into_response())
}

/// Who the update log attributes a caller's writes to.
pub fn author(c: &Caller) -> Author {
    Author {
        person: Some(c.person_id()),
        api_key: c.api_key_id(),
        via_agent: c.via_agent(),
    }
}

fn credential(headers: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for name in AUTH_HEADERS {
        for v in headers.get_all(&name) {
            out.append(name.clone(), v.clone());
        }
    }
    out
}

// A cookie rides along on any cross-site WebSocket: without a Bearer header the Origin must be one of ours.
async fn check_origin(st: &AppState, headers: &HeaderMap) -> Result<()> {
    if headers.contains_key(header::AUTHORIZATION) {
        return Ok(());
    }
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return Err(bad_origin());
    };
    if own_origins(st).await.iter().any(|o| same_origin(o, origin)) {
        Ok(())
    } else {
        Err(bad_origin())
    }
}

/// The origins the server's pages are served from, read now: the stored public URL, then the configured domain.
pub async fn own_origins(st: &AppState) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(db) = st.db() {
        match settings::get::<String>(db.pool(), omz_identity::PUBLIC_URL_SETTING).await {
            Ok(Some(url)) => out.push(url),
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(error = %e, "reading the public URL for a socket's origin check failed");
            }
        }
    }
    out.extend(st.config().domain.as_ref().map(|d| format!("https://{d}")));
    out
}

/// `url` and `origin` name the same scheme, host and port.
pub fn same_origin(url: &str, origin: &str) -> bool {
    let (Ok(a), Ok(b)) = (url::Url::parse(url), url::Url::parse(origin)) else {
        return false;
    };
    let host = |u: &url::Url| u.host_str().map(str::to_ascii_lowercase);
    a.scheme() == b.scheme()
        && host(&a).is_some()
        && host(&a) == host(&b)
        && a.port_or_known_default() == b.port_or_known_default()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    Reauth,
    Lost,
    Level(Level),
}

// The credential must still resolve to the same principal; the page must still be visible at the same level.
async fn verdict(st: &AppState, p: &LivePeer, page: Uuid) -> Verdict {
    let Ok(now) = (st.authenticator())(st, &p.cred).await else {
        return Verdict::Reauth;
    };
    if !same_principal(&now, &p.actor) {
        return Verdict::Reauth;
    }
    let Ok(c) = Caller::resolve_fresh(st, &now, p.origin).await else {
        return Verdict::Lost;
    };
    if c.read().is_err() {
        return Verdict::Lost;
    }
    match acl::page(st, &c, page).await {
        Ok(a) => Verdict::Level(a.level),
        Err(Error::NotFound { .. } | Error::Forbidden { .. }) => Verdict::Lost,
        Err(Error::Domain { status, .. })
            if status == StatusCode::NOT_FOUND || status == StatusCode::FORBIDDEN =>
        {
            Verdict::Lost
        }
        Err(e) => {
            tracing::warn!(%page, error = %e, "re-checking a live socket failed; the next sweep retries");
            Verdict::Level(p.level)
        }
    }
}

#[expect(clippy::match_same_arms, reason = "arms kept apart to name each case")]
fn same_principal(now: &Actor, then: &Actor) -> bool {
    match (now, then) {
        (Actor::User { id: a, .. }, Actor::User { id: b, .. }) => a == b,
        (Actor::ApiKey { key_id: a, .. }, Actor::ApiKey { key_id: b, .. }) => a == b,
        _ => false,
    }
}

// Flips the socket's right to write under the room lock, ordered against every apply, and kicks it.
// Returns the room and the last update accepted before the flip.
async fn act(st: &AppState, page: Uuid, p: &LivePeer, v: Verdict) -> Option<(Arc<DocRoom>, u64)> {
    let (writes, code, why) = match v {
        Verdict::Level(l) if l == p.level => return None,
        Verdict::Level(l) => (
            l >= Level::Edit,
            close::LEVEL_CHANGED,
            "access level changed",
        ),
        Verdict::Reauth => (false, close::UNAUTHENTICATED, "authenticate again"),
        Verdict::Lost => (false, close::REVOKED, "access revoked"),
    };
    let Some(room) = rooms(st).ok().and_then(|r| r.peek(page)) else {
        p.writable.store(writes, Ordering::Release);
        return None;
    };
    let fence = room
        .fence(|| p.writable.store(writes, Ordering::Release))
        .await;
    room.kick(Some(p.conn), code, why);
    Some((room, fence))
}

async fn recheck_peers(st: &AppState, peers: Vec<(Uuid, LivePeer)>) -> Vec<(Arc<DocRoom>, u64)> {
    let mut fences = Vec::new();
    for (page, p) in peers {
        let v = verdict(st, &p, page).await;
        fences.extend(act(st, page, &p, v).await);
    }
    fences
}

async fn flushed_within(fences: Vec<(Arc<DocRoom>, u64)>, wait: Duration) -> bool {
    let waits = fences
        .iter()
        .map(|(room, ticket)| room.wait_durable(*ticket, wait));
    let mut stored = true;
    for (r, (room, _)) in future::join_all(waits).await.into_iter().zip(&fences) {
        if let Err(e) = r {
            tracing::warn!(page = %room.id, error = %e, "updates accepted before an access change are not stored yet");
            stored = false;
        }
    }
    stored
}

/// Re-checks the sockets of `pages` (every socket when `None`) before returning.
pub async fn recheck(st: &AppState, pages: Option<&[Uuid]>) {
    let peers = live(st).peers_where(|p, _| pages.is_none_or(|ps| ps.contains(p)));
    flushed_within(recheck_peers(st, peers).await, FLUSH_WAIT).await;
}

/// After an access change on `pages` commits: sockets re-checked and loaded rooms fenced; true = not all stored
/// within [`ACCESS_FLUSH_WAIT`].
pub async fn access_changed(st: &AppState, pages: &[Uuid]) -> bool {
    let peers = live(st).peers_where(|p, _| pages.contains(p));
    let mut fences = recheck_peers(st, peers).await;
    if let Ok(rooms) = rooms(st) {
        for room in rooms.all().into_iter().filter(|r| pages.contains(&r.id)) {
            let ticket = room.fence(|| ()).await;
            fences.push((room, ticket));
        }
    }
    !flushed_within(fences, ACCESS_FLUSH_WAIT).await
}

/// Re-checks the sockets of these people (their principals or sessions changed).
pub async fn recheck_people(st: &AppState, people: &[Uuid]) {
    let peers = live(st).peers_where(|_, p| people.contains(&p.who));
    flushed_within(recheck_peers(st, peers).await, FLUSH_WAIT).await;
}

// While any socket is open, every one is re-checked every sweep period.
fn ensure_sweep(st: &AppState) {
    let l = live(st);
    if l.sweeping.swap(true, Ordering::AcqRel) {
        return;
    }
    drop(tokio::spawn(sweep(st.clone(), l)));
}

async fn sweep(st: AppState, l: Arc<Live>) {
    let mut closing = l.closing.subscribe();
    loop {
        let wait = l.sweep_every();
        tokio::select! {
            () = time::sleep(wait) => {}
            _ = closing.wait_for(|c| *c) => return,
        }
        if l.sockets() == 0 && stop_sweeping(&l) {
            return;
        }
        recheck(&st, None).await;
    }
}

// Stops unless a socket registered meanwhile (then this sweep carries on).
fn stop_sweeping(l: &Live) -> bool {
    l.sweeping.store(false, Ordering::Release);
    l.sockets() == 0 || l.sweeping.swap(true, Ordering::AcqRel)
}

/// Runs with the docs hub: a boot sweep derives pages left behind.
/// When the server stops, sockets close with 1001 once their last updates are read.
/// Then every room stores what it accepted and stale loaded pages are derived.
pub fn start(state: &AppState) {
    let hub = hub::hub(state);
    let st = state.clone();
    hub.spawn(|mut stopping| async move {
        if st.db().is_ok() {
            tokio::select! {
                swept = catchup::sweep(&st) => log_sweep(swept),
                () = stopping.wait() => {}
            }
        }
        stopping.wait().await;
        stop(&st).await;
    });
}

#[expect(
    clippy::cognitive_complexity,
    reason = "ported verbatim from Folio; one ordered protocol step per branch"
)]
fn log_sweep(swept: Result<catchup::Caught>) {
    match swept {
        Ok(c) => tracing::info!(
            derived = c.derived,
            failed = c.failed,
            "docs boot sweep done"
        ),
        Err(e) => tracing::warn!(error = %e, "docs boot sweep failed; edits derive their pages"),
    }
}

/// Closes every socket, stores every room's queue (bounded by [`STOP_FLUSH_WAIT`]), derives what is behind, then
/// unloads the rooms.
pub async fn stop(st: &AppState) {
    let l = live(st);
    l.closing.send_replace(true);
    let Some(rooms) = l.rooms.get() else { return };
    rooms.flush_all(STOP_FLUSH_WAIT).await;
    catchup::drain(st, catchup::DRAIN_WAIT).await;
    rooms.close_all();
}

#[cfg(test)]
mod tests {
    use super::same_origin;

    #[test]
    fn origins_match_on_scheme_host_and_port() {
        assert!(same_origin(
            "https://Docs.Example.org",
            "https://docs.example.org"
        ));
        assert!(same_origin(
            "https://docs.example.org/wiki/",
            "https://docs.example.org:443"
        ));
        assert!(!same_origin(
            "https://docs.example.org",
            "http://docs.example.org"
        ));
        assert!(!same_origin(
            "https://docs.example.org",
            "https://docs.example.org:8443"
        ));
        assert!(!same_origin(
            "https://docs.example.org",
            "https://evil.example"
        ));
        assert!(!same_origin("not a url", "https://docs.example.org"));
        assert!(!same_origin("https://docs.example.org", "null"));
        assert!(!same_origin("data:text/plain,x", "data:text/plain,x"));
    }
}
