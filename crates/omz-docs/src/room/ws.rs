//! y-websocket peers (every room kind): one read loop plus one write task per connection. Each binary
//! message carries one or more y-protocol messages exactly as `y-websocket` sends them; text frames are ignored.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::body::Bytes;
use axum::{
    extract::ws::{CloseFrame, Message as WsMessage, Utf8Bytes, WebSocket},
    response::{IntoResponse, Response},
};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{FutureExt as _, SinkExt as _, StreamExt as _};
use tokio::sync::{broadcast, mpsc, watch};
use uuid::Uuid;
use yrs::ClientID;
use yrs::encoding::read::Cursor;
use yrs::sync::{AwarenessUpdate, Message, MessageReader, SyncMessage};
use yrs::updates::decoder::DecoderV1;

use omz_core::{Error, Result};

use super::acks::{Acks, count_message};
use super::{
    Applied, Author, Durable, Frame, RESYNC_CLOSES, Room, RoomStore, SHUTDOWN_ACK_WAIT,
    next_peer_id,
};
use axum::http;
use axum::http::header;
use std::fmt;
use std::future;
use std::panic;
use std::result;
use tokio::task;
use tokio::time;
use tokio::time::MissedTickBehavior;

/// Largest accepted message or frame: images travel as `data:` URLs of up to 2 MiB inside one update.
pub const MAX_MESSAGE_BYTES: usize = 8 << 20;
/// Server → client ping interval.
pub const PING_EVERY: Duration = Duration::from_secs(30);
/// A peer that sends nothing (not even a pong) for this long is dropped.
pub const READ_TIMEOUT: Duration = Duration::from_secs(90);
const SEND_TIMEOUT: Duration = Duration::from_secs(15);
const DIRECT_CAPACITY: usize = 32;
/// Frames read in one go when a peer has a backlog (their updates land as one transaction).
const MAX_BATCH_FRAMES: usize = 64;
const MAX_BATCH_BYTES: usize = 1 << 20;
/// What one peer may still send after the shutdown close (with [`super::SHUTDOWN_DRAIN`], bounds the exit).
const DRAIN_MAX_BYTES: usize = 1 << 20;
/// How long a closing peer waits for the room to store what it sent.
const CLOSE_FLUSH: Duration = Duration::from_secs(5);
/// A peer whose update waits on one the room never got is asked to re-sync; still waiting after this, it is closed.
const RESYNC_WAIT: Duration = Duration::from_secs(5);

/// Close codes the server sends; 4403 and 4404 mean "do not reconnect".
pub mod close {
    pub const NORMAL: u16 = 1000;
    pub const GOING_AWAY: u16 = 1001;
    pub const INVALID: u16 = 1007;
    /// An update the room refuses (nested too deep, or content rooms do not hold)
    pub const POLICY: u16 = 1008;
    pub const TOO_BIG: u16 = 1009;
    pub const SERVER_ERROR: u16 = 1011;
    pub const TOO_SLOW: u16 = 1013;
    /// The credential does not resolve: authenticate again, then reconnect.
    pub const UNAUTHENTICATED: u16 = 4401;
    pub const REVOKED: u16 = 4403;
    pub const DELETED: u16 = 4404;
    /// The caller's access level changed: refetch it, then reconnect.
    pub const LEVEL_CHANGED: u16 = 4409;
    /// An update that would grow the page past its size bound (`docs_page_full`); not a strike.
    pub const PAGE_FULL: u16 = 4413;
}

// 423 room_held with Retry-After: the room cannot take edits until an operator repairs its stored rows.
pub fn held_off(reason: &str) -> Response {
    let mut res = super::room_held(reason).into_response();
    res.headers_mut()
        .insert(header::RETRY_AFTER, http::HeaderValue::from_static("300"));
    res
}

/// Socket URL options: `?ack=1` asks for durable acknowledgements (y-protocol message `room::DURABLE_TAG`).
#[derive(Debug, Default, serde::Deserialize, utoipa::IntoParams)]
pub struct SocketQuery {
    pub ack: Option<String>,
}

impl SocketQuery {
    pub fn wants_ack(&self) -> bool {
        matches!(self.ack.as_deref(), Some("1" | "true"))
    }
}

enum Outgoing {
    Data(Bytes),
    Close(u16, &'static str),
}

/// One socket's view of a room: who it is, whether its document updates count, and whose presence it may set.
pub struct Peer<S: RoomStore> {
    pub room: Arc<Room<S>>,
    pub person: Uuid,
    /// Who the update log attributes this peer's writes to
    pub author: Author,
    pub closing: watch::Receiver<bool>,
    /// False = read-only: sync updates from this peer are dropped (awareness still counts); may flip live
    pub writable: Arc<AtomicBool>,
    /// `Some` = presence pinned to who the socket is (see [`Identity`]); canvases keep any state
    pub identity: Option<Identity>,
    /// Opted in to durable acknowledgements (`?ack=1`); everyone else's traffic is unchanged
    pub ack: bool,
}

impl<S: RoomStore> fmt::Debug for Peer<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Peer").finish_non_exhaustive()
    }
}

// Unregisters the peer however its task ends (including a panic).
struct PeerGuard<S: RoomStore> {
    room: Arc<Room<S>>,
    peer: u64,
    controlled: HashSet<ClientID>,
    author: Author,
    writable: Arc<AtomicBool>,
    identity: Option<Identity>,
    /// When this peer was asked to re-sync for a missing dependency
    asked: Option<time::Instant>,
    /// Count acknowledgements (`?ack=1`)
    acks: Option<Arc<Acks>>,
}

impl<S: RoomStore> Drop for PeerGuard<S> {
    fn drop(&mut self) {
        self.room.leave(self.peer, &self.controlled);
    }
}

/// Serves one upgraded socket until it closes.
#[expect(
    clippy::cognitive_complexity,
    reason = "ported verbatim from Folio; one ordered protocol step per branch"
)]
pub async fn serve<S: RoomStore>(p: Peer<S>, socket: WebSocket) {
    let peer = next_peer_id();
    let bcast = p.room.join();
    let acks = p.ack.then(|| Arc::new(Acks::default()));
    let tap = acks.as_ref().map(|book| AckTap {
        book: Arc::clone(book),
        stored: p.room.stored_rx(),
    });
    let mut guard = PeerGuard {
        room: Arc::clone(&p.room),
        peer,
        controlled: HashSet::new(),
        author: p.author,
        writable: p.writable,
        identity: p.identity,
        asked: None,
        acks,
    };
    let (sink, stream) = socket.split();
    let (direct, direct_rx) = mpsc::channel::<Outgoing>(DIRECT_CAPACITY);
    greet(&p.room, &direct, p.ack).await;
    let shutting_down = p.closing.clone();
    let out = Outbound {
        direct: direct_rx,
        bcast,
        peer,
        person: p.person,
        closing: p.closing,
        ack: p.ack,
        tap,
    };
    let mut writer = tokio::spawn(write_loop(sink, out));
    let mut stream = stream;
    let writer_done = read_loop(&p.room, &mut stream, &direct, &mut guard, &mut writer).await;
    if writer_done && *shutting_down.borrow() {
        drain_on_shutdown(&p.room, &mut stream, &mut guard).await;
    } else if writer_done {
        let (msgs, _) = drain_ready(&mut stream, Vec::new());
        on_messages(&p.room, msgs, &direct, &mut guard).await;
    }
    drop(guard);
    drop(direct);
    if let Err(e) = p.room.wait_flushed(CLOSE_FLUSH).await {
        tracing::warn!(kind = S::KIND, id = %p.room.id, error = %e, "peer left before its updates were stored");
    }
    if !writer_done
        && time::timeout(Duration::from_secs(2), &mut writer)
            .await
            .is_err()
    {
        writer.abort();
    }
}

// On `?ack=1` a count acknowledgement of 0 comes first: the server confirms what it stores.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
async fn greet<S: RoomStore>(room: &Room<S>, direct: &mpsc::Sender<Outgoing>, ack: bool) {
    match room.greeting(ack).await {
        Ok(msgs) => {
            let first = ack.then(|| count_message(0));
            first
                .into_iter()
                .chain(msgs)
                .for_each(|m| drop(direct.try_send(Outgoing::Data(m))));
        }
        Err(e) => {
            tracing::warn!(kind = S::KIND, id = %room.id, error = %e, "room greeting failed");
            drop(direct.try_send(Outgoing::Close(close::SERVER_ERROR, "load failed")));
        }
    }
}

// Returns true when the writer ended first (the socket is gone or a close was sent).
async fn read_loop<S: RoomStore>(
    room: &Arc<Room<S>>,
    stream: &mut SplitStream<WebSocket>,
    direct: &mpsc::Sender<Outgoing>,
    guard: &mut PeerGuard<S>,
    writer: &mut task::JoinHandle<()>,
) -> bool {
    loop {
        let next = tokio::select! {
            _ = &mut *writer => return true,
            next = time::timeout(READ_TIMEOUT, stream.next()) => next,
        };
        let msg = match next {
            Ok(Some(Ok(msg))) => msg,
            Ok(Some(Err(e))) => return too_big(&e, direct),
            _ => return false,
        };
        let (msgs, failed) = drain_ready(stream, vec![msg]);
        if !on_messages(room, msgs, direct, guard).await {
            return false;
        }
        if let Some(e) = failed {
            return too_big(&e, direct);
        }
    }
}

// `msgs` plus every frame already received (a backlog), up to MAX_BATCH_FRAMES / MAX_BATCH_BYTES; a read error
// ends the batch. Never waits for the network.
fn drain_ready(
    stream: &mut SplitStream<WebSocket>,
    mut msgs: Vec<WsMessage>,
) -> (Vec<WsMessage>, Option<axum::Error>) {
    let mut bytes: usize = msgs.iter().map(frame_len).sum();
    while msgs.len() < MAX_BATCH_FRAMES && bytes < MAX_BATCH_BYTES {
        match stream.next().now_or_never() {
            Some(Some(Ok(m))) => {
                bytes += frame_len(&m);
                msgs.push(m);
            }
            Some(Some(Err(e))) => return (msgs, Some(e)),
            _ => break,
        }
    }
    (msgs, None)
}

/// After the shutdown close, what the peer sent before it saw the close is stored like any frame (deploys keep
/// typing), until its close, a refusal, [`super::SHUTDOWN_DRAIN`] or [`DRAIN_MAX_BYTES`].
async fn drain_on_shutdown<S: RoomStore>(
    room: &Arc<Room<S>>,
    stream: &mut SplitStream<WebSocket>,
    g: &mut PeerGuard<S>,
) {
    let deadline = time::Instant::now() + super::SHUTDOWN_DRAIN;
    let mut budget = DRAIN_MAX_BYTES;
    while let Ok(Some(Ok(msg))) = time::timeout_at(deadline, stream.next()).await {
        let (msgs, _) = drain_ready(stream, vec![msg]);
        budget = budget.saturating_sub(msgs.iter().map(frame_len).sum());
        let (updates, closed) = sync_updates(msgs);
        if !drain_store(room, g, &updates, deadline).await || closed || budget == 0 {
            return;
        }
    }
}

// Stores drained updates like any others (scanner, write permission as of now, room caps); false once refused.
async fn drain_store<S: RoomStore>(
    room: &Arc<Room<S>>,
    g: &mut PeerGuard<S>,
    updates: &[Vec<u8>],
    deadline: time::Instant,
) -> bool {
    if updates.is_empty() {
        return true;
    }
    let batch: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
    let applied = time::timeout_at(
        deadline,
        room.apply_remote_gated(g.peer, g.author, &batch, &g.writable),
    );
    let Ok(applied) = applied.await else {
        return false;
    };
    let Err(error) = applied else { return true };
    tracing::warn!(kind = S::KIND, id = %room.id, peer = g.peer, error = %error, "an update read after the shutdown close was refused");
    count_refusal(
        room,
        g,
        &Refused {
            error,
            bytes: batch.iter().map(|u| u.len()).sum(),
        },
    );
    false
}

// The document updates in `msgs` (nothing is answered after the close), and whether the peer's close is among them.
fn sync_updates(msgs: Vec<WsMessage>) -> (Vec<Vec<u8>>, bool) {
    let mut updates = Vec::new();
    for msg in msgs {
        match msg {
            WsMessage::Binary(bytes) => updates.extend(
                decode_frame(&bytes)
                    .into_iter()
                    .flatten()
                    .filter_map(update_of),
            ),
            WsMessage::Close(_) => return (updates, true),
            WsMessage::Text(_) | WsMessage::Ping(_) | WsMessage::Pong(_) => {}
        }
    }
    (updates, false)
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn update_of(m: Message) -> Option<Vec<u8>> {
    match m {
        Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) => Some(u),
        _ => None,
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn frame_len(m: &WsMessage) -> usize {
    match m {
        WsMessage::Binary(b) => b.len(),
        _ => 0,
    }
}

// tungstenite's capacity error means the frame or message is over the limit.
fn too_big(e: &axum::Error, direct: &mpsc::Sender<Outgoing>) -> bool {
    if e.to_string().contains("Space limit exceeded") {
        drop(direct.try_send(Outgoing::Close(close::TOO_BIG, "message too big")));
    }
    false
}

// False when the peer should be dropped.
async fn on_messages<S: RoomStore>(
    room: &Arc<Room<S>>,
    msgs: Vec<WsMessage>,
    direct: &mpsc::Sender<Outgoing>,
    guard: &mut PeerGuard<S>,
) -> bool {
    let mut decoded = Vec::new();
    let mut open = true;
    for msg in msgs {
        match msg {
            WsMessage::Binary(bytes) => decoded.push((decode_frame(&bytes), bytes.len())),
            WsMessage::Close(_) => {
                open = false;
                break;
            }
            WsMessage::Text(_) | WsMessage::Ping(_) | WsMessage::Pong(_) => {}
        }
    }
    let Err(r) = handle_all(room, decoded, direct, guard).await else {
        return open;
    };
    let (code, reason) = close_for::<S>(&r.error);
    count_refusal(room, guard, &r);
    tracing::debug!(kind = S::KIND, id = %room.id, peer = guard.peer, code, error = %r.error, "closing peer");
    drop(direct.send(Outgoing::Close(code, reason)).await);
    false
}

/// Why a peer's message closed it, and the message's size (an update batch's, else its frame's).
struct Refused {
    error: Error,
    bytes: usize,
}

fn refused(bytes: usize) -> impl FnOnce(Error) -> Refused {
    move |error| Refused { error, bytes }
}

// A refused message (1008/1007) is a strike toward the hold on new sockets, whenever it is read.
// The store hears of every refusal, 4413 included; docs pages audit them.
fn count_refusal<S: RoomStore>(room: &Arc<Room<S>>, guard: &PeerGuard<S>, r: &Refused) {
    let (code, reason) = close_for::<S>(&r.error);
    if !matches!(code, close::POLICY | close::INVALID | close::PAGE_FULL) {
        return;
    }
    tracing::warn!(kind = S::KIND, id = %room.id, peer = guard.peer, error = %r.error, "refused an update: closing peer");
    let kind = if code == close::INVALID {
        "invalid_message"
    } else {
        reason
    };
    let (told, author, bytes) = (Arc::clone(room), guard.author, r.bytes);
    drop(tokio::spawn(async move {
        told.store().on_refused(told.id, author, kind, bytes).await;
    }));
    if code == close::PAGE_FULL {
        return;
    }
    if let Some(who) = guard.author.api_key.or(guard.author.person) {
        super::depth::strikes::refused(room.id, who);
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn close_for<S: RoomStore>(e: &Error) -> (u16, &'static str) {
    match e {
        Error::BadRequest { .. } => (close::INVALID, "invalid message"),
        Error::Domain {
            code: c @ ("room_too_deep" | "room_update_unsupported" | "docs_table_too_large"),
            ..
        } => (close::POLICY, *c),
        Error::Domain {
            code: "docs_page_full",
            ..
        } => (close::PAGE_FULL, "docs_page_full"),
        Error::NotFound { .. } => (close::DELETED, S::DELETED),
        _ => (close::SERVER_ERROR, "server error"),
    }
}

/// Decodes every y-protocol message in one WebSocket frame.
pub fn decode_frame(bytes: &[u8]) -> Result<Vec<Message>> {
    panic::catch_unwind(|| {
        let mut decoder = DecoderV1::new(Cursor::new(bytes));
        MessageReader::new(&mut decoder).collect::<result::Result<Vec<_>, _>>()
    })
    .map_err(|panic| {
        drop(panic);
        super::bad_update("undecodable message".into())
    })?
    .map_err(|e| super::bad_update(format!("undecodable message: {e}")))
}

// Messages in order; consecutive document updates are applied together, before anything that follows them.
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
async fn handle_all<S: RoomStore>(
    room: &Arc<Room<S>>,
    frames: Vec<(Result<Vec<Message>>, usize)>,
    direct: &mpsc::Sender<Outgoing>,
    g: &mut PeerGuard<S>,
) -> result::Result<(), Refused> {
    let mut batch: Vec<Vec<u8>> = Vec::new();
    for (frame, len) in frames {
        for msg in frame.map_err(refused(len))? {
            match msg {
                Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) => batch.push(u),
                other => {
                    flush(room, &mut batch, direct, g).await?;
                    answer(room, other, direct, g).await.map_err(refused(len))?;
                }
            }
        }
    }
    flush(room, &mut batch, direct, g).await
}

async fn answer<S: RoomStore>(
    room: &Arc<Room<S>>,
    msg: Message,
    direct: &mpsc::Sender<Outgoing>,
    g: &mut PeerGuard<S>,
) -> Result<()> {
    match handle_message(room, msg, g).await? {
        Some(reply) => send_direct(direct, reply).await,
        None => Ok(()),
    }
}

// Applies the batched updates (refused at apply time when the peer is read-only), then re-sync bookkeeping.
#[expect(clippy::map_unwrap_or, reason = "ported verbatim from Folio")]
async fn flush<S: RoomStore>(
    room: &Arc<Room<S>>,
    batch: &mut Vec<Vec<u8>>,
    direct: &mpsc::Sender<Outgoing>,
    g: &mut PeerGuard<S>,
) -> result::Result<(), Refused> {
    if batch.is_empty() {
        return Ok(());
    }
    let updates: Vec<&[u8]> = batch.iter().map(Vec::as_slice).collect();
    let owed = g.acks.as_ref().map(|a| a.owed()).unwrap_or_default();
    let bytes = updates.iter().map(|u| u.len()).sum();
    let taken = room
        .take_remote(g.peer, g.author, &updates, &g.writable, owed)
        .await
        .map_err(refused(bytes))?;
    if let Some(acks) = &g.acks {
        acks.record(updates.len(), &taken);
    }
    batch.clear();
    resync(room, taken.applied, direct, g)
        .await
        .map_err(refused(0))
}

// A dependency the room never got: ask the sender for what it has (SyncStep1); close it if that does not help.
#[expect(
    clippy::cognitive_complexity,
    reason = "ported verbatim from Folio; one ordered protocol step per branch"
)]
async fn resync<S: RoomStore>(
    room: &Arc<Room<S>>,
    applied: Applied,
    direct: &mpsc::Sender<Outgoing>,
    g: &mut PeerGuard<S>,
) -> Result<()> {
    if !applied.missing {
        g.asked = None;
        return Ok(());
    }
    if applied.added && g.asked.is_none() {
        g.asked = Some(time::Instant::now());
        tracing::warn!(kind = S::KIND, id = %room.id, peer = g.peer, "update waits on a missing one: asking to re-sync");
        return send_direct(direct, room.sync_step1().await?).await;
    }
    if g.asked.is_some_and(|at| at.elapsed() > RESYNC_WAIT) {
        RESYNC_CLOSES.fetch_add(1, Ordering::Relaxed);
        tracing::warn!(kind = S::KIND, id = %room.id, peer = g.peer, "still missing after a re-sync: closing");
        return Err(super::internal("missing updates after a re-sync"));
    }
    Ok(())
}

// What to answer the sender directly, if anything; auth is decided at upgrade time and custom tags are ignored.
#[expect(clippy::match_same_arms, reason = "arms kept apart to name each case")]
async fn handle_message<S: RoomStore>(
    room: &Arc<Room<S>>,
    msg: Message,
    g: &mut PeerGuard<S>,
) -> Result<Option<Vec<u8>>> {
    match msg {
        Message::Sync(SyncMessage::SyncStep1(sv)) => room.sync_step2(&sv).await.map(Some),
        Message::Sync(_) => Ok(None),
        Message::Awareness(update) => {
            let update = own_states(update, g.identity.as_ref(), &g.controlled, |c| {
                room.has_presence(c)
            });
            room.apply_awareness(g.peer, update, &mut g.controlled)
                .map(|()| None)
        }
        Message::AwarenessQuery => Ok(room.awareness_message()),
        Message::Auth(_) | Message::Custom(..) => Ok(None),
    }
}

/// Who a socket is, for rooms that pin presence to it.
/// States must carry `user.id == id`; `agent` is always the server's: this socket's agent, or none.
#[derive(Clone, Debug)]
pub struct Identity {
    pub id: String,
    /// `{"id", "name"}` of the agent behind the socket's credential
    pub agent: Option<serde_json::Value>,
}

/// Largest awareness state an identity-pinned room relays (bytes of its JSON).
pub const MAX_AWARENESS_STATE_BYTES: usize = 8 * 1024;

// With an identity, states carry `user.id` = that identity and fit the bound.
// `agent` is the server's to set, so a client's is dropped.
// A peer changes or removes only its own clients' states: no presence spoofing or takeover.
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn own_states(
    mut update: AwarenessUpdate,
    identity: Option<&Identity>,
    controlled: &HashSet<ClientID>,
    taken: impl Fn(ClientID) -> bool,
) -> AwarenessUpdate {
    update.clients.retain(|_, e| well_formed(&e.json));
    let Some(me) = identity else { return update };
    update.clients.retain(|client, e| {
        let mine = controlled.contains(client);
        match pinned_state(&e.json, me) {
            Pinned::Removal => mine,
            Pinned::Keep(json) if mine || !taken(*client) => {
                e.json = json;
                true
            }
            _ => false,
        }
    });
    update
}

/// Every room relays only states that are a JSON object or null (anything else can break peers' editors).
fn well_formed(json: &str) -> bool {
    matches!(
        serde_json::from_str::<serde_json::Value>(json),
        Ok(serde_json::Value::Object(_) | serde_json::Value::Null)
    )
}

enum Pinned {
    Removal,
    Keep(Arc<str>),
    Drop,
}

fn pinned_state(json: &str, me: &Identity) -> Pinned {
    if json.len() > MAX_AWARENESS_STATE_BYTES {
        return Pinned::Drop;
    }
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(json) else {
        return Pinned::Drop;
    };
    if v.is_null() {
        return Pinned::Removal;
    }
    let mine = v.pointer("/user/id").and_then(serde_json::Value::as_str) == Some(me.id.as_str());
    if !mine || !super::presence::cursor_ok(v.get("cursor")) {
        return Pinned::Drop;
    }
    let Some(o) = v.as_object_mut() else {
        return Pinned::Drop;
    };
    o.remove("agent");
    if let Some(agent) = &me.agent {
        o.insert("agent".into(), agent.clone());
    }
    Pinned::Keep(Arc::from(v.to_string()))
}

async fn send_direct(direct: &mpsc::Sender<Outgoing>, msg: Vec<u8>) -> Result<()> {
    direct
        .send(Outgoing::Data(Bytes::from(msg)))
        .await
        .map_err(|gone| super::internal(&format!("peer writer gone: {gone}")))
}

struct Outbound {
    direct: mpsc::Receiver<Outgoing>,
    bcast: broadcast::Receiver<Frame>,
    peer: u64,
    person: Uuid,
    closing: watch::Receiver<bool>,
    ack: bool,
    tap: Option<AckTap>,
}

/// The writer's side of count acknowledgements: this socket's book and the room's stored counter.
struct AckTap {
    book: Arc<Acks>,
    stored: watch::Receiver<Durable>,
}

// Resolves with the next count to send once something was stored or recorded (never without a book).
async fn ack_due(tap: Option<&mut AckTap>) -> Option<u64> {
    let Some(tap) = tap else {
        return future::pending().await;
    };
    tokio::select! {
        changed = tap.stored.changed() => if changed.is_err() { return future::pending().await },
        () = tap.book.nudged() => {}
    }
    tap.book.due(tap.stored.borrow_and_update().stored)
}

// Before a close the server sends: the count of what is stored (at shutdown after a bounded wait for it).
async fn final_ack(
    sink: &mut SplitSink<WebSocket, WsMessage>,
    tap: Option<&mut AckTap>,
    code: u16,
) {
    let Some(tap) = tap else { return };
    if code == close::GOING_AWAY
        && let Some(last) = tap.book.last_ticket()
    {
        drop(time::timeout(SHUTDOWN_ACK_WAIT, tap.stored.wait_for(|d| d.stored >= last)).await);
    }
    let Some(n) = tap.book.due(tap.stored.borrow().stored) else {
        return;
    };
    drop(
        time::timeout(
            SHUTDOWN_ACK_WAIT,
            sink.send(WsMessage::Binary(count_message(n))),
        )
        .await,
    );
}

enum Outcome {
    Send(WsMessage),
    Skip,
    Close(Option<(u16, &'static str)>),
}

async fn write_loop(mut sink: SplitSink<WebSocket, WsMessage>, mut out: Outbound) {
    let mut ping = time::interval_at(time::Instant::now() + PING_EVERY, PING_EVERY);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let close_with = loop {
        let msg = match next_outgoing(&mut out, &mut ping).await {
            Outcome::Send(msg) => msg,
            Outcome::Skip => continue,
            Outcome::Close(close_with) => break close_with,
        };
        if !matches!(
            time::timeout(SEND_TIMEOUT, sink.send(msg)).await,
            Ok(Ok(()))
        ) {
            break None;
        }
    };
    if let Some((code, reason)) = close_with {
        if code != close::NORMAL {
            final_ack(&mut sink, out.tap.as_mut(), code).await;
        }
        let frame = CloseFrame {
            code,
            reason: Utf8Bytes::from_static(reason),
        };
        drop(time::timeout(SEND_TIMEOUT, sink.send(WsMessage::Close(Some(frame)))).await);
    }
}

async fn next_outgoing(out: &mut Outbound, ping: &mut time::Interval) -> Outcome {
    tokio::select! {
        d = out.direct.recv() => match d {
            Some(Outgoing::Data(b)) => Outcome::Send(WsMessage::Binary(b)),
            Some(Outgoing::Close(code, reason)) => Outcome::Close(Some((code, reason))),
            None => Outcome::Close(Some((close::NORMAL, ""))),
        },
        f = out.bcast.recv() => on_frame(f, out.peer, out.person, out.ack),
        n = ack_due(out.tap.as_mut()) => n.map_or(Outcome::Skip, |n| Outcome::Send(WsMessage::Binary(count_message(n)))),
        _ = ping.tick() => Outcome::Send(WsMessage::Ping(Bytes::new())),
        _ = out.closing.wait_for(|c| *c) => Outcome::Close(Some((close::GOING_AWAY, "server shutting down"))),
    }
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
fn on_frame(
    f: result::Result<Frame, broadcast::error::RecvError>,
    peer: u64,
    person: Uuid,
    ack: bool,
) -> Outcome {
    match f {
        Ok(frame) => route(frame, peer, person, ack),
        Err(broadcast::error::RecvError::Lagged(_)) => {
            Outcome::Close(Some((close::TOO_SLOW, "too slow")))
        }
        Err(broadcast::error::RecvError::Closed) => Outcome::Close(Some((close::GOING_AWAY, ""))),
    }
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
)]
fn route(frame: Frame, peer: u64, person: Uuid, ack: bool) -> Outcome {
    match frame {
        Frame::Data {
            origin,
            echo: false,
            ..
        } if origin == peer => Outcome::Skip,
        Frame::Data { bytes, .. } => Outcome::Send(WsMessage::Binary(bytes)),
        Frame::Durable(bytes) | Frame::Near(bytes) if ack => {
            Outcome::Send(WsMessage::Binary(bytes))
        }
        Frame::Kick {
            person: target,
            spare,
            code,
            reason,
        } if spare != peer && target.is_none_or(|t| t == person) => {
            Outcome::Close(Some((code, reason)))
        }
        Frame::Durable(_) | Frame::Near(_) | Frame::Kick { .. } => Outcome::Skip,
    }
}

#[cfg(test)]
mod tests {
    use axum::http::{StatusCode, header};

    use super::{DRAIN_MAX_BYTES, MAX_BATCH_BYTES, MAX_MESSAGE_BYTES, held_off};

    #[test]
    fn socket_bounds_are_mebibytes() {
        assert_eq!(MAX_MESSAGE_BYTES, 8 * 1024 * 1024);
        assert_eq!(MAX_BATCH_BYTES, 1024 * 1024);
        assert_eq!(DRAIN_MAX_BYTES, 1024 * 1024);
    }

    #[test]
    fn a_held_room_answers_423_with_retry_after() {
        let res = held_off("rows need repair");
        assert_eq!(res.status(), StatusCode::LOCKED);
        assert_eq!(
            res.headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok()),
            Some("300")
        );
    }
}
