//! The live streams of one server and the dispatcher that feeds them.
//! Each event costs one visibility query over every stream's reader.
//! Its frame then goes into the queue of each stream that may hear it.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

use super::filter::{self, Item, Levels, Reader, Seen, Target, Wire};
use crate::caller::Level;
use crate::events::{DocsEvent, events};
use crate::hub::{Stopping, hub};

/// Live streams one person may hold.
pub const MAX_STREAMS_PER_PERSON: usize = 5;
/// Live streams one server holds.
pub const MAX_STREAMS: usize = 10_000;
/// Frames queued per stream; a stream further behind is told to `resync`.
pub const QUEUE: usize = 256;

/// Pages and spaces a stream remembers being told about (oldest out): `access` frames go only to those.
pub const TOLD_CAP: usize = 1024;

/// What a stream was told about, with the level it had then (bounded, oldest out).
#[derive(Debug, Default)]
pub struct Told {
    level: HashMap<Uuid, (i16, u64)>,
    order: BTreeMap<u64, Uuid>,
    seq: u64,
}

impl Told {
    pub fn get(&self, id: Uuid) -> Option<i16> {
        self.level.get(&id).map(|(level, _)| *level)
    }

    pub fn remember(&mut self, id: Uuid, level: i16) {
        self.forget(id);
        self.seq += 1;
        self.level.insert(id, (level, self.seq));
        self.order.insert(self.seq, id);
        while self.level.len() > TOLD_CAP {
            let Some((_, old)) = self.order.pop_first() else {
                break;
            };
            self.level.remove(&old);
        }
    }

    /// Every id the stream was told about.
    pub fn ids(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.level.keys().copied()
    }

    pub fn forget(&mut self, id: Uuid) {
        if let Some((_, seq)) = self.level.remove(&id) {
            self.order.remove(&seq);
        }
    }

    /// Forgets everything: after a failed re-check nothing told may be trusted by a later purge or access frame.
    pub fn clear(&mut self) {
        self.level.clear();
        self.order.clear();
    }
}

/// One live stream as the dispatcher sees it.
#[derive(Debug)]
pub struct Sub {
    person: Uuid,
    keys: Mutex<Arc<[String]>>,
    tx: mpsc::Sender<Arc<str>>,
    lagged: AtomicBool,
    woken: Notify,
    told: Mutex<Told>,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Sub {
    fn new(person: Uuid, keys: &[String], tx: mpsc::Sender<Arc<str>>) -> Self {
        Self {
            person,
            keys: Mutex::new(keys.into()),
            tx,
            lagged: AtomicBool::new(false),
            woken: Notify::new(),
            told: Mutex::default(),
        }
    }

    pub fn reader(&self) -> Reader {
        Reader {
            person: self.person,
            keys: Arc::clone(&*guard(&self.keys)),
        }
    }

    /// New principal keys (the stream re-resolved its credential); the next event is decided with them.
    pub fn set_keys(&self, keys: &[String]) {
        *guard(&self.keys) = keys.into();
    }

    pub fn told(&self) -> MutexGuard<'_, Told> {
        guard(&self.told)
    }

    /// Queues one frame; never waits. A full queue marks the stream lagged, and nothing queues until it resyncs.
    pub fn push(&self, data: Arc<str>) {
        if self.lagged.load(Ordering::Acquire) {
            return;
        }
        if let Err(mpsc::error::TrySendError::Full(_)) = self.tx.try_send(data) {
            self.lag();
        }
    }

    /// True once: the stream fell behind and its next frame is `resync`.
    pub fn take_lag(&self) -> bool {
        self.lagged.swap(false, Ordering::AcqRel)
    }

    /// Resolves when the stream is marked lagged.
    pub async fn woken(&self) {
        self.woken.notified().await;
    }

    fn lag(&self) {
        self.lagged.store(true, Ordering::Release);
        self.woken.notify_one();
    }
}

/// Every live stream of a server.
#[derive(Debug, Default)]
pub struct Streams {
    subs: Mutex<HashMap<u64, Arc<Sub>>>,
    next: AtomicU64,
    dispatching: OnceLock<()>,
}

impl Streams {
    fn subs(&self) -> MutexGuard<'_, HashMap<u64, Arc<Sub>>> {
        self.subs.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A joined stream: its queue, and its place in the registry until dropped.
#[derive(Debug)]
pub struct Joined {
    pub sub: Arc<Sub>,
    pub rx: mpsc::Receiver<Arc<str>>,
    id: u64,
    streams: Arc<Streams>,
}

impl Drop for Joined {
    fn drop(&mut self) {
        self.streams.subs().remove(&self.id);
    }
}

fn streams(state: &AppState) -> Arc<Streams> {
    state.extension(Streams::default)
}

fn too_many(message: String) -> Error {
    Error::Domain {
        status: StatusCode::TOO_MANY_REQUESTS,
        code: "docs_too_many_streams",
        message,
        hint: "Close another Docs tab or event stream, then retry.",
    }
}

/// Live streams on the server of `state`.
pub fn live(state: &AppState) -> usize {
    streams(state).subs().len()
}

/// Registers a stream of `person` reading with `keys`; starts the dispatcher on first use.
pub fn join(state: &AppState, person: Uuid, keys: &[String]) -> Result<Joined> {
    let streams = streams(state);
    if streams.dispatching.set(()).is_ok() {
        dispatch(state, Arc::clone(&streams));
    }
    let (tx, rx) = mpsc::channel(QUEUE);
    let sub = Arc::new(Sub::new(person, keys, tx));
    let id = streams.next.fetch_add(1, Ordering::Relaxed);
    {
        let mut subs = streams.subs();
        if subs.len() >= MAX_STREAMS {
            return Err(too_many(
                "the server holds as many event streams as it can".to_owned(),
            ));
        }
        let own = subs.values().filter(|sub| sub.person == person).count();
        if own >= MAX_STREAMS_PER_PERSON {
            return Err(too_many(format!(
                "a person holds at most {MAX_STREAMS_PER_PERSON} event streams"
            )));
        }
        subs.insert(id, Arc::clone(&sub));
    }
    Ok(Joined {
        sub,
        rx,
        id,
        streams,
    })
}

fn dispatch(state: &AppState, streams: Arc<Streams>) {
    let state = state.clone();
    let mut rx = events(&state).subscribe();
    hub(&state).spawn(|mut stopping: Stopping| async move {
        loop {
            let received = tokio::select! {
                () = stopping.wait() => return,
                received = rx.recv() => received,
            };
            match received {
                Ok(event) => {
                    if let Err(error) = send(&state, &streams, event).await {
                        tracing::warn!(%error, "docs: event dispatch failed; streams resync");
                        lag_all(&streams);
                    }
                }
                Err(RecvError::Lagged(_)) => lag_all(&streams),
                Err(RecvError::Closed) => return,
            }
        }
    });
}

fn lag_all(streams: &Streams) {
    for sub in streams.subs().values() {
        sub.lag();
    }
}

/// Sends one event to every stream whose reader may see it now.
/// Each stream gets `access` frames first for the levels that changed.
/// An access change or a move then re-checks what each stream was told about in that space.
pub async fn send(state: &AppState, streams: &Streams, event: DocsEvent) -> Result<()> {
    let subs: Vec<Arc<Sub>> = streams.subs().values().cloned().collect();
    if subs.is_empty() {
        return Ok(());
    }
    let recheck = filter::rechecks(&event);
    let (target, wire) = filter::wire(event);
    let sent = match decide(state, &subs, &target).await {
        Ok((seen, at)) => {
            let target = target.resolved(at);
            let data = frame(&wire.at(at));
            for (i, sub) in subs.iter().enumerate() {
                deliver(sub, &target, seen.get(&i).copied(), &data);
            }
            Ok(())
        }
        Err(e) => Err(e),
    };
    if let Some(space) = recheck
        && let Err(e) = recheck_told(state, &subs, space).await
    {
        for sub in &subs {
            sub.told().clear();
        }
        return Err(e);
    }
    sent
}

fn frame(wire: &Wire) -> Arc<str> {
    serde_json::to_string(wire).unwrap_or_default().into()
}

fn readers(subs: &[Arc<Sub>]) -> Vec<Reader> {
    subs.iter().map(|sub| sub.reader()).collect()
}

// A person's own event: present = it hears it.
// A purge: the space it names now; its `viewers` decided the page inside the purge.
async fn decide(state: &AppState, subs: &[Arc<Sub>], target: &Target) -> Result<Levels> {
    let (page, space) = match *target {
        Target::Person(person) => {
            let own = subs
                .iter()
                .enumerate()
                .filter(|(_, sub)| sub.person == person)
                .map(|(i, _)| (i, Seen::default()))
                .collect();
            return Ok((own, None));
        }
        Target::Gone { space, .. } => (None, Some(space)),
        Target::PageNow(page) => (Some(page), None),
        Target::Names { page, space } => (page, space),
    };
    let mut conn = state.db()?.pool().acquire().await?;
    filter::levels(&mut conn, &readers(subs), page, space).await
}

// Every told page in `space`, or the space itself, its stream cannot see now: one null each, then forgotten.
async fn recheck_told(state: &AppState, subs: &[Arc<Sub>], space: Uuid) -> Result<()> {
    let told: Vec<(i32, Uuid)> = subs
        .iter()
        .enumerate()
        .flat_map(|(i, sub)| {
            let r = i32::try_from(i).unwrap_or(i32::MAX);
            sub.told().ids().map(|id| (r, id)).collect::<Vec<_>>()
        })
        .collect();
    if told.is_empty() {
        return Ok(());
    }
    let mut conn = state.db()?.pool().acquire().await?;
    let hidden = filter::hidden(&mut conn, &readers(subs), &told, space).await?;
    for (i, item) in hidden {
        if let Some(sub) = subs.get(i) {
            lose(sub, item);
        }
    }
    Ok(())
}

fn deliver(sub: &Sub, target: &Target, seen: Option<Seen>, data: &Arc<str>) {
    match target {
        Target::Person(_) if seen.is_some() => sub.push(Arc::clone(data)),
        Target::Person(_) | Target::PageNow(_) => {}
        Target::Names { page, space } => {
            names(sub, *page, *space, seen.unwrap_or_default(), data);
        }
        Target::Gone {
            page,
            space,
            viewers,
        } => gone(
            sub,
            (*page, *space),
            viewers,
            seen.unwrap_or_default().space,
            data,
        ),
    }
}

// `access` frames for what the stream was told about first; then the frame, only if it can see all it names.
fn names(sub: &Sub, page: Option<Uuid>, space: Option<Uuid>, seen: Seen, data: &Arc<str>) {
    let mut told = sub.told();
    let page_ok = level_change(sub, &mut told, page.map(Item::Page), seen.page);
    let space_ok = level_change(sub, &mut told, space.map(Item::Space), seen.space);
    if !(page_ok && space_ok) {
        return;
    }
    for (id, level) in [(page, seen.page), (space, seen.space)] {
        if let (Some(id), Some(level)) = (id, level) {
            told.remember(id, level);
        }
    }
    sub.push(Arc::clone(data));
}

// One named item: lost (one null, then forgotten) or a new level, if the stream was told about it; true = it sees it.
fn level_change(sub: &Sub, told: &mut Told, item: Option<Item>, now: Option<i16>) -> bool {
    let Some(item) = item else {
        return true;
    };
    match (told.get(item.id()), now) {
        (Some(_), None) => {
            told.forget(item.id());
            sub.push(frame(&item.access(None)));
        }
        (Some(before), Some(level)) if before != level && level > 0 => {
            told.remember(item.id(), level);
            sub.push(frame(&item.access(Some(level))));
        }
        (Some(_) | None, Some(_)) | (None, None) => {}
    }
    now.is_some()
}

// A purge reaches only streams told about the page.
// They hear `deleted` when they could view it inside the purge or admin its space now, and still see the space.
// Any other told stream gets one bare null.
fn gone(
    sub: &Sub,
    (page, space): (Uuid, Uuid),
    viewers: &[String],
    now: Option<i16>,
    data: &Arc<str>,
) {
    let mut told = sub.told();
    if told.get(page).is_none() {
        return;
    }
    told.forget(page);
    let sees_space = level_change(sub, &mut told, Some(Item::Space(space)), now);
    let could_view = sub.reader().keys.iter().any(|key| viewers.contains(key));
    if sees_space && (could_view || now == Some(Level::Admin.rank())) {
        sub.push(Arc::clone(data));
    } else {
        sub.push(frame(&Item::Page(page).access(None)));
    }
}

fn lose(sub: &Sub, item: Item) {
    let mut told = sub.told();
    if told.get(item.id()).is_some() {
        told.forget(item.id());
        sub.push(frame(&item.access(None)));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{Value, json};
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use super::{Sub, TOLD_CAP, Told, deliver};
    use crate::m3::events::filter::{Seen, Target};

    const PAGE: Uuid = Uuid::from_u128(1);
    const SPACE: Uuid = Uuid::from_u128(2);
    const ANA: Uuid = Uuid::from_u128(3);

    fn sub() -> (Sub, mpsc::Receiver<Arc<str>>) {
        let (tx, rx) = mpsc::channel(16);
        (Sub::new(ANA, &["person:a".to_owned()], tx), rx)
    }

    fn frames(rx: &mut mpsc::Receiver<Arc<str>>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(data) = rx.try_recv() {
            out.push(serde_json::from_str(&data).unwrap());
        }
        out
    }

    fn seen(page: Option<i16>, space: Option<i16>) -> Seen {
        Seen { page, space }
    }

    #[test]
    fn told_items_get_one_access_frame_when_the_level_changes_or_is_lost() {
        let (s, mut rx) = sub();
        let data: Arc<str> = Arc::from(r#"{"type":"page"}"#);
        let names = Target::Names {
            page: Some(PAGE),
            space: Some(SPACE),
        };
        deliver(&s, &names, None, &data);
        assert!(frames(&mut rx).is_empty(), "never told and sees nothing");
        deliver(&s, &names, Some(seen(Some(1), Some(1))), &data);
        assert_eq!(frames(&mut rx), vec![json!({"type":"page"})]);
        deliver(&s, &names, Some(seen(Some(3), Some(1))), &data);
        assert_eq!(
            frames(&mut rx),
            vec![
                json!({"type":"access","page_id":PAGE,"space_id":null,"my_level":"edit"}),
                json!({"type":"page"})
            ]
        );
        deliver(&s, &names, Some(seen(None, Some(1))), &data);
        assert_eq!(
            frames(&mut rx),
            vec![json!({"type":"access","page_id":PAGE,"space_id":null,"my_level":null})]
        );
        deliver(&s, &names, Some(seen(None, Some(1))), &data);
        assert!(frames(&mut rx).is_empty(), "a lost page is told once");
        deliver(&s, &names, Some(seen(None, None)), &data);
        assert_eq!(
            frames(&mut rx),
            vec![json!({"type":"access","page_id":null,"space_id":SPACE,"my_level":null})]
        );
    }

    #[test]
    fn a_purge_reaches_only_streams_told_about_the_page() {
        let (s, mut rx) = sub();
        let data: Arc<str> = Arc::from(r#"{"op":"deleted"}"#);
        let purged = |viewers: &[&str]| Target::Gone {
            page: PAGE,
            space: SPACE,
            viewers: viewers
                .iter()
                .map(|key| (*key).to_owned())
                .collect::<Vec<_>>()
                .into(),
        };
        let lost = json!({"type":"access","page_id":PAGE,"space_id":null,"my_level":null});
        deliver(&s, &purged(&["person:a"]), Some(seen(None, Some(1))), &data);
        assert!(frames(&mut rx).is_empty(), "never told about it");
        s.told().remember(PAGE, 1);
        deliver(&s, &purged(&["person:a"]), Some(seen(None, Some(1))), &data);
        assert_eq!(frames(&mut rx), vec![json!({"op":"deleted"})]);
        s.told().remember(PAGE, 1);
        deliver(&s, &purged(&[]), Some(seen(None, Some(1))), &data);
        assert_eq!(frames(&mut rx), vec![lost.clone()], "no record of viewers");
        s.told().remember(PAGE, 1);
        deliver(&s, &purged(&[]), Some(seen(None, Some(4))), &data);
        assert_eq!(
            frames(&mut rx),
            vec![json!({"op":"deleted"})],
            "a space admin"
        );
        s.told().remember(PAGE, 1);
        s.told().remember(SPACE, 1);
        deliver(&s, &purged(&["person:a"]), Some(seen(None, None)), &data);
        let space_lost = json!({"type":"access","page_id":null,"space_id":SPACE,"my_level":null});
        assert_eq!(frames(&mut rx), vec![space_lost, lost]);
    }

    #[test]
    fn told_forgets_the_oldest_past_its_cap() {
        let mut told = Told::default();
        let first = Uuid::now_v7();
        told.remember(first, 1);
        for _ in 0..TOLD_CAP {
            told.remember(Uuid::now_v7(), 1);
        }
        assert_eq!(told.ids().count(), TOLD_CAP);
        assert_eq!(told.get(first), None);
        told.clear();
        assert_eq!(told.ids().count(), 0);
    }
}
