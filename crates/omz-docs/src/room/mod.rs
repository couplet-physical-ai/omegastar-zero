//! In-memory Yjs rooms (one per live document): a write applies, broadcasts and queues under the room lock (no
//! database wait); one writer task per room stores the whole queue per round (stored = applied = broadcast order).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use tokio::sync::{Notify, RwLock, RwLockReadGuard, RwLockWriteGuard, broadcast, watch};
use uuid::Uuid;
use yrs::encoding::read::Error as ReadError;
use yrs::error::UpdateError;
use yrs::sync::{Awareness, AwarenessUpdate, Message, SyncMessage};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{ClientID, Doc, ReadTxn, StateVector, Transact, TransactionMut, Update};

use omz_core::{Error, Result};

use acks::near_full_message;
use axum::http;
use depth::{Depths, Refusal};
use futures_util::future;
use gauge::{Gauge, compact_bytes};
pub use permits::{Permits, ROOM_LOAD_PERMITS, ROOM_LOAD_WAIT, db_busy};
use std::fmt;
use std::iter;
use std::mem;
use std::result;
use store::{DocsStore, Stored};
use tokio::runtime;
use tokio::task;
use tokio::time;
use ws::close;

pub mod acks;
pub mod depth;
pub mod gauge;
mod permits;
#[cfg(test)]
mod pg_tests;
pub mod presence;
pub mod store;
#[cfg(test)]
mod tests;
pub mod ws;

/// Rooms idle (no peers, no REST use) this long are dropped from memory.
pub const IDLE_EVICT: Duration = Duration::from_secs(60);
/// The update log is compacted into a snapshot after this many updates.
pub const COMPACT_EVERY: usize = 200;
/// Frames buffered per room; a peer that falls further behind is disconnected (close 1013).
pub const BROADCAST_CAPACITY: usize = 256;
/// `update` events go to members at most this often per room (leading edge plus one trailing).
pub const EVENT_THROTTLE: Duration = Duration::from_secs(2);
/// Awareness client ids one connection may publish (y-websocket uses one per document).
pub const MAX_AWARENESS_CLIENTS_PER_PEER: usize = 16;
/// Origin of server-side writes (REST ops, renames); never a peer id.
pub const SERVER_ORIGIN: u64 = 0;
/// How long a peer closed for shutdown is still read (what it sent before seeing the close is stored).
pub const SHUTDOWN_DRAIN: Duration = Duration::from_secs(2);
/// How long an `?ack=1` peer's close at shutdown waits for what it sent to be stored (its last count ack).
pub const SHUTDOWN_ACK_WAIT: Duration = Duration::from_secs(1);
/// Bytes of applied-but-unstored updates a room may queue; past it, writers wait (sockets stop being read).
pub const MAX_QUEUE_BYTES: usize = 16 << 20;
/// The same bound across every room of the process (every room kind together).
pub const MAX_TOTAL_QUEUE_BYTES: usize = 256 << 20;

static QUEUED_BYTES: AtomicUsize = AtomicUsize::new(0);
static FREED: LazyLock<Notify> = LazyLock::new(Notify::new);
/// How long a server-side write or a durable read waits for the room's queue to be stored.
pub const FLUSH_WAIT: Duration = Duration::from_secs(10);
/// Pauses between attempts to store a batch; after the last one every peer is closed (1011, they resync).
const RETRY_BACKOFF_MS: &[u64] = &[100, 200, 400, 800, 1600, 3200];
/// Then storing is retried this often until it succeeds: nothing accepted is dropped while the process lives.
const RETRY_EVERY: Duration = Duration::from_secs(5);
/// y-protocol message tag of the durable acknowledgement (payload: the stored state vector, lib0 v1).
pub const DURABLE_TAG: u8 = 100;

static NEXT_PEER: AtomicU64 = AtomicU64::new(1);

pub fn next_peer_id() -> u64 {
    NEXT_PEER.fetch_add(1, Ordering::Relaxed)
}

fn lock<T>(m: &StdMutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A server-side failure the client can only retry.
pub fn internal(what: &str) -> Error {
    Error::Domain {
        status: http::StatusCode::INTERNAL_SERVER_ERROR,
        code: "docs_internal",
        message: format!("room: {what}"),
        hint: "Retry. If it keeps failing, check the server log.",
    }
}

/// A message or update the room cannot read (a socket closes 1007).
pub fn bad_update(message: String) -> Error {
    Error::BadRequest {
        code: "docs_bad_update",
        message,
    }
}

// A server transaction (ops, rename, writers) the index refuses: too deep answers its typed 422, nothing stored;
// anything else is a server bug.
fn produced_refusal(refusal: &Refusal) -> Error {
    match refusal {
        Refusal::TooDeep { .. } | Refusal::Unsupported(_) | Refusal::TableTooLarge(_) => {
            refusal.error()
        }
        Refusal::Malformed(_) | Refusal::Missing => {
            internal("a transaction produced an unplaceable update")
        }
    }
}

/// 423 for a room whose stored rows include one it cannot place: nothing new is accepted until an operator repairs it.
pub fn room_held(reason: &str) -> Error {
    Error::Domain {
        status: http::StatusCode::LOCKED,
        code: "room_held",
        message: format!("this room is read-only until it is repaired: {reason}"),
        hint: "Its stored rows are kept exactly as they are; edits made meanwhile stay on your device.",
    }
}

fn recovering() -> Error {
    Error::Domain {
        status: http::StatusCode::SERVICE_UNAVAILABLE,
        code: "room_recovering",
        message: "this document is reloading after a server error".into(),
        hint: "Retry in a moment.",
    }
}

/// Who a write is attributed to in the update log (stores may keep it; canvases ignore it).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Author {
    pub person: Option<Uuid>,
    /// The API key the write came with
    pub api_key: Option<Uuid>,
    /// Made through an agent (MCP)
    pub via_agent: bool,
}

/// Where a kind of room keeps its document and whom it tells about changes.
pub trait RoomStore: Send + Sync + Sized + 'static {
    /// The entity in errors and logs (e.g. `canvas`).
    const KIND: &'static str;
    /// The close reason peers get when the document is deleted.
    const DELETED: &'static str;
    /// Largest compacted document an update that inserts may leave (`None`: unbounded); see [`super::gauge`].
    const MAX_STATE_BYTES: Option<usize> = None;
    /// Refuse new updates that set a table cell's `colspan`/`rowspan` out of range (stored rows always load).
    const TABLE_SPANS: bool = false;
    /// `within` = what is left of the open's [`ROOM_LOAD_WAIT`].
    /// A database store bounds its statements by it.
    /// So a load the opener gave up on, dropped at the deadline, frees its connection too.
    fn load(&self, id: Uuid, within: Duration) -> impl Future<Output = Result<Stored>> + Send;
    /// Stores `rows` (update, author) in one round trip; returns the highest seq written.
    fn append_batch(
        &self,
        id: Uuid,
        rows: &[(Vec<u8>, Author)],
    ) -> impl Future<Output = Result<i64>> + Send;
    /// Replaces the log up to `upto` with `state`; returns the updates deleted.
    fn compact(
        &self,
        id: Uuid,
        upto: i64,
        state: &[u8],
    ) -> impl Future<Output = Result<u64>> + Send;
    /// Durable updates landed (at most once per [`EVENT_THROTTLE`] per room, plus one trailing call).
    fn on_update(&self, room: Arc<Room<Self>>) -> impl Future<Output = Result<()>> + Send;
    /// A peer's message was refused and its socket closed (`kind`: why, `bytes`: its size); nothing by default.
    fn on_refused(
        &self,
        id: Uuid,
        author: Author,
        kind: &'static str,
        bytes: usize,
    ) -> impl Future<Output = ()> + Send {
        let _ = (id, author, kind, bytes);
        async {}
    }
}

/// One frame fanned out to every peer.
/// Awareness frames echo to their origin too.
/// So a lone client hears its own presence renewal and never trips the provider's 30 s silence timeout.
#[derive(Clone, Debug)]
pub enum Frame {
    Data {
        origin: u64,
        bytes: Bytes,
        echo: bool,
    },
    /// The durable acknowledgement, for sockets that asked for it (`?ack=1`).
    Durable(Bytes),
    /// The near-full signal (message 103), for `?ack=1` sockets.
    Near(Bytes),
    /// Disconnect `person`'s peers (everybody when `None`) but peer `spare` (0 = none) with a close code.
    Kick {
        person: Option<Uuid>,
        spare: u64,
        code: u16,
        reason: &'static str,
    },
}

/// The loaded document of a room.
pub struct DocState {
    doc: Doc,
    /// Container depth of every element (checked before yrs applies anything)
    depths: Depths,
    produced: Arc<StdMutex<Vec<Vec<u8>>>>,
    loaded_updates: usize,
    /// Bytes loaded: (snapshot plus rows, rows after the snapshot)
    loaded_bytes: (usize, usize),
    last_seq: i64,
    /// A stored row the room cannot place (kept as stored; the room is read-only)
    held: Option<String>,
}

impl fmt::Debug for DocState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocState").finish_non_exhaustive()
    }
}

impl DocState {
    async fn load<S: RoomStore>(ctx: &RoomCtx<S>, id: Uuid, deadline: Deadline) -> Result<Self> {
        let stored = ctx.stored(id, deadline).await?;
        let doc = Doc::new();
        let mut depths = if S::TABLE_SPANS {
            Depths::with_spans()
        } else {
            Depths::default()
        };
        let (last_seq, held) = replay(&doc, &mut depths, S::KIND, id, &stored)?;
        let produced: Arc<StdMutex<Vec<Vec<u8>>>> = Arc::default();
        let sink = Arc::clone(&produced);
        doc.observe_update_v1("omegastar-persist", move |_, e| {
            lock(&sink).push(e.update.clone());
        })
        .map_err(|e| internal(&format!("observing the doc: {e}")))?;
        let rows: usize = stored.updates.iter().map(|u| u.1.len()).sum();
        let loaded_bytes = (
            stored.snapshot.as_ref().map_or(0, |s| s.1.len()) + rows,
            rows,
        );
        Ok(Self {
            doc,
            depths,
            produced,
            loaded_updates: stored.updates.len(),
            loaded_bytes,
            last_seq,
            held,
        })
    }

    pub fn doc(&self) -> &Doc {
        &self.doc
    }

    fn take_produced(&self) -> Option<Vec<u8>> {
        let mut produced = mem::take(&mut *lock(&self.produced));
        if produced.len() <= 1 {
            return produced.pop();
        }
        yrs::merge_updates_v1(&produced)
            .inspect_err(|e| tracing::error!(error = %e, "merging room updates failed"))
            .ok()
    }
}

// Applies the snapshot then every later update, each measured first. A row nested too deep (or holding what rooms
// refuse) keeps the room from opening; a row it cannot place is never dropped: the room is held (read-only).
fn replay(
    doc: &Doc,
    depths: &mut Depths,
    kind: &str,
    id: Uuid,
    stored: &Stored,
) -> Result<(i64, Option<String>)> {
    let mut last_seq = stored.snapshot.as_ref().map_or(0, |s| s.0);
    let mut held = None;
    let mut txn = doc.transact_mut();
    for (seq, blob) in stored.snapshot.iter().chain(stored.updates.iter()) {
        last_seq = last_seq.max(*seq);
        if let Err(why) = replay_row(&mut txn, depths, blob) {
            let reason = stored_refusal(kind, id, *seq, why)?;
            held.get_or_insert(reason);
        }
    }
    if held.is_none() && txn.has_missing_updates() {
        tracing::error!(kind, %id, "stored rows wait on content the room lacks: the room is held");
        held = Some("stored rows wait on content the room lacks".into());
    }
    Ok((last_seq, held))
}

/// What the room load does with these stored rows: the depth index it builds and why the room would be held.
/// `Err` when the room would not open at all. The report runs exactly this.
pub fn replay_stored(kind: &str, id: Uuid, stored: &Stored) -> Result<(Depths, Option<String>)> {
    let doc = Doc::new();
    let mut depths = Depths::default();
    let (_, held) = replay(&doc, &mut depths, kind, id, stored)?;
    Ok((depths, held))
}

// Why one stored row was not applied.
#[derive(Debug, thiserror::Error)]
enum RowError {
    #[error("refused by the depth check")]
    Refused(Refusal),
    #[error("the update does not decode: {0}")]
    Undecodable(#[from] ReadError),
    #[error("the update does not apply: {0}")]
    Unappliable(#[from] UpdateError),
    #[error("the decoder panicked")]
    Panicked,
}

fn replay_row(
    txn: &mut TransactionMut<'_>,
    depths: &mut Depths,
    blob: &[u8],
) -> result::Result<(), RowError> {
    let added = depths.check(blob).map_err(RowError::Refused)?;
    let applied = panic::catch_unwind(AssertUnwindSafe(|| {
        let update = Update::decode_v1(blob)?;
        txn.apply_update(update).map_err(RowError::from)
    }));
    match applied {
        Ok(Ok(())) => {
            depths.commit(added);
            Ok(())
        }
        Ok(Err(e)) => Err(e),
        Err(_panic) => Err(RowError::Panicked),
    }
}

// Too deep or unsupported closes the room (422); anything else holds it, with the reason readers are shown.
fn stored_refusal(kind: &str, id: Uuid, seq: i64, why: RowError) -> Result<String> {
    let reason = match why {
        RowError::Refused(r @ (Refusal::TooDeep { .. } | Refusal::Unsupported(_))) => {
            tracing::error!(kind, %id, seq, refusal = ?r, "stored document refused by the depth check: the room stays closed");
            return Err(r.error());
        }
        RowError::Refused(Refusal::Missing) => {
            format!("stored row {seq} depends on content the room lacks")
        }
        RowError::Refused(Refusal::Malformed(why)) => {
            format!("stored row {seq} is inconsistent ({why})")
        }
        RowError::Refused(Refusal::TableTooLarge(key)) => {
            format!("stored row {seq} sets {key} out of range")
        }
        why @ (RowError::Undecodable(_) | RowError::Unappliable(_) | RowError::Panicked) => {
            format!("stored row {seq} cannot be read ({why})")
        }
    };
    tracing::error!(kind, %id, seq, reason, "a stored row the room cannot place: the room is held read-only");
    Ok(reason)
}

/// `new` covers every clock of `old` and is not equal to it: an acknowledgement never announces less than before.
pub fn advanced(new: &StateVector, old: &StateVector) -> bool {
    new != old && old.iter().all(|(client, clock)| new.get(client) >= *clock)
}

// The room's writer: rounds until the queue is empty (the next enqueue starts a new one).
async fn write_queue<S: RoomStore>(room: Arc<Room<S>>) {
    loop {
        let batch = {
            let mut q = lock(&room.queue);
            if q.items.is_empty() {
                q.writing = false;
                return;
            }
            mem::take(&mut q.items)
        };
        room.store_round(batch).await;
    }
}

// Consecutive updates of one author merged into one row (attribution stays per run).
fn runs(batch: &[Queued]) -> Vec<(Vec<u8>, Author)> {
    let mut out: Vec<(Vec<Vec<u8>>, Author)> = Vec::new();
    for q in batch {
        match out.last_mut() {
            Some((ups, a)) if *a == q.author => ups.push(q.update.clone()),
            _ => out.push((vec![q.update.clone()], q.author)),
        }
    }
    out.into_iter()
        .flat_map(|(ups, a)| merged(ups).into_iter().map(move |u| (u, a)))
        .collect()
}

fn merged(ups: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
    if ups.len() < 2 {
        return ups;
    }
    match yrs::merge_updates_v1(&ups) {
        Ok(one) => vec![one],
        Err(e) => {
            tracing::warn!(error = %e, "merging queued updates failed; storing them one by one");
            ups
        }
    }
}

// Every update in order, measured first, then `sized`.
// One that needs what the document lacks is not applied; its sender re-syncs.
// Notes whether they left or added to updates waiting on ones the document lacks.
fn apply_all(
    txn: &mut TransactionMut<'_>,
    depths: &Depths,
    updates: &[&[u8]],
    sized: impl FnOnce(&TransactionMut<'_>) -> Result<()>,
) -> Result<Applied> {
    match depths.admit(updates) {
        Err(Refusal::Missing) => {
            return Ok(Applied {
                missing: true,
                added: true,
            });
        }
        Err(refusal) => return Err(refusal.error()),
        Ok(()) => {}
    }
    sized(txn)?;
    let before = waiting(txn);
    for update in updates {
        let decoded =
            Update::decode_v1(update).map_err(|e| bad_update(format!("invalid update: {e}")))?;
        txn.apply_update(decoded)
            .map_err(|e| bad_update(format!("update rejected: {e}")))?;
    }
    let after = waiting(txn);
    Ok(Applied {
        missing: txn.has_missing_updates(),
        added: after.is_some() && after != before,
    })
}

// What a socket sent (this batch, plus `owed` from earlier ones) that the document does not hold yet.
fn lacking(
    txn: &TransactionMut<'_>,
    mut owed: StateVector,
    updates: &[&[u8]],
    applied: Applied,
) -> StateVector {
    if applied.missing {
        for u in updates {
            reach(u, &mut owed);
        }
    }
    let sv = txn.state_vector();
    if owed.iter().all(|(client, clock)| sv.get(client) >= *clock) {
        StateVector::default()
    } else {
        owed
    }
}

// Raises `into` to the end of every element `update` inserts or deletes (unreadable: to a clock never held).
fn reach(update: &[u8], into: &mut StateVector) {
    let Ok(u) = Update::decode_v1(update) else {
        return into.set_max(ClientID::new(0), u32::MAX);
    };
    let inserted = u.insertions(true);
    for (client, ranges) in inserted.iter().chain(u.delete_set().iter()) {
        if let Some(r) = ranges.iter().next_back() {
            into.set_max(*client, r.end);
        }
    }
}

#[expect(clippy::map_unwrap_or, reason = "ported verbatim from Folio")]
fn waiting(txn: &TransactionMut<'_>) -> Option<(StateVector, usize)> {
    let store = txn.store();
    let blocks = store.pending_update().map(|p| p.update.encode_v1().len());
    let ds = store.pending_ds().map_or(0, |d| d.encode_v1().len());
    blocks.map(|b| {
        (
            store
                .pending_update()
                .map(|p| p.missing.clone())
                .unwrap_or_default(),
            b + ds,
        )
    })
}

#[derive(Default)]
struct Throttle {
    last: Option<Instant>,
    trailing: bool,
}

/// What a room needs from its hub: the store, its registry (for eviction) and the room-load permits.
struct RoomCtx<S: RoomStore> {
    store: Arc<S>,
    registry: Weak<Rooms<S>>,
    loads: Arc<Loads>,
}

impl<S: RoomStore> Clone for RoomCtx<S> {
    fn clone(&self) -> Self {
        Self {
            store: Arc::clone(&self.store),
            registry: Weak::clone(&self.registry),
            loads: Arc::clone(&self.loads),
        }
    }
}

impl<S: RoomStore> RoomCtx<S> {
    // Only the database read holds a room-load permit (replay is CPU work); permit wait + read end by `deadline`.
    async fn stored(&self, id: Uuid, deadline: Deadline) -> Result<Stored> {
        let Some(_permit) = self.loads.permits.acquire(left(deadline)).await else {
            return Err(open_expired(S::KIND, id, "room-load permit"));
        };
        let read = time::timeout_at(deadline, self.store.load(id, left(deadline))).await;
        read.unwrap_or_else(|_| Err(open_expired(S::KIND, id, "stored rows")))
    }
}

/// When an open of a room must have answered: its start plus [`ROOM_LOAD_WAIT`], whatever other opens do.
type Deadline = time::Instant;

fn left(deadline: Deadline) -> Duration {
    deadline.saturating_duration_since(time::Instant::now())
}

fn open_expired(kind: &str, id: Uuid, waiting_on: &str) -> Error {
    tracing::warn!(kind, %id, waiting_on, "room open passed its deadline (db_busy)");
    db_busy("opening this document")
}

/// The room-load permits (one set per process, shared by every room kind) and how long an open may take.
struct Loads {
    permits: Permits,
    wait_ms: AtomicU64,
}

impl Loads {
    fn deadline(&self) -> Deadline {
        time::Instant::now() + Duration::from_millis(self.wait_ms.load(Ordering::Acquire))
    }
}

/// One open document.
pub struct Room<S: RoomStore = DocsStore> {
    pub id: Uuid,
    ctx: RoomCtx<S>,
    doc: RwLock<Option<DocState>>,
    awareness: StdMutex<Awareness>,
    tx: broadcast::Sender<Frame>,
    peers: AtomicUsize,
    last_active: StdMutex<Instant>,
    evict_scheduled: AtomicBool,
    throttle: StdMutex<Throttle>,
    closed: AtomicBool,
    evicted: AtomicBool,
    queue: StdMutex<Queue>,
    durable: watch::Sender<Durable>,
    /// The state vector of what is stored (sent as the durable acknowledgement)
    durable_sv: StdMutex<StateVector>,
    /// A transaction panicked: unusable until its queue is stored and the document reloads
    poisoned: AtomicBool,
    durable_seq: AtomicI64,
    since_snapshot: AtomicUsize,
    /// Bytes of rows stored since the last snapshot
    since_bytes: AtomicUsize,
    /// Why the room is read-only (set when it loads; see [`room_held`])
    held: StdMutex<Option<String>>,
    /// The document's compacted size against the store's bound
    gauge: StdMutex<Gauge>,
}

impl<S: RoomStore> fmt::Debug for Room<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Room").finish_non_exhaustive()
    }
}

type WriteGuard<'a> = RwLockWriteGuard<'a, Option<DocState>>;

/// An applied update waiting to be stored.
struct Queued {
    update: Vec<u8>,
    author: Author,
    sv: StateVector,
    ticket: u64,
}

#[derive(Default)]
struct Queue {
    items: Vec<Queued>,
    bytes: usize,
    /// Last ticket handed out (tickets count queued updates)
    issued: u64,
    writing: bool,
}

/// Tickets stored so far, and tickets given up because the room closed before they were stored.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Durable {
    pub(crate) stored: u64,
    abandoned: u64,
}

/// What a server write did: its update's ticket (None: it changed nothing) and whether it is stored yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Written {
    pub ticket: Option<u64>,
    pub stored: bool,
}

/// How an applied update ended: stored, or dropped because its room closed before the store.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Settled {
    Stored,
    Abandoned,
}

/// What a transaction did: its result, its own ticket (it changed the document) and the latest ticket issued.
struct Done<R> {
    out: R,
    own: Option<u64>,
    latest: u64,
}

/// Who wrote a transaction: the server (its size is checked after it ran) or a peer (checked before).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Server,
    Peer,
}

/// What a room took of one socket batch (for count acknowledgements, see [`super::acks`]).
#[derive(Debug, Default)]
pub struct Taken {
    pub applied: Applied,
    /// The ticket that stores it (`None`: nothing applied, the socket may not write)
    pub ticket: Option<u64>,
    /// What the socket sent that the document still lacks (a later batch settles it)
    pub owed: StateVector,
}

fn loaded(g: &mut Option<DocState>) -> Result<&mut DocState> {
    g.as_mut().ok_or_else(|| internal("not loaded"))
}

/// What applying a peer's updates did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Applied {
    /// The document holds updates waiting for ones it never got
    pub missing: bool,
    /// ...and these updates added to that wait (their sender must re-sync)
    pub added: bool,
}

/// Peer updates whose dependencies stayed missing after a re-sync request (closed 1011).
pub static RESYNC_CLOSES: AtomicU64 = AtomicU64::new(0);

impl<S: RoomStore> Room<S> {
    fn new(id: Uuid, ctx: RoomCtx<S>) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            id,
            ctx,
            doc: RwLock::new(None),
            awareness: StdMutex::new(Awareness::new(Doc::new())),
            tx,
            peers: AtomicUsize::new(0),
            last_active: StdMutex::new(Instant::now()),
            evict_scheduled: AtomicBool::new(false),
            throttle: StdMutex::default(),
            closed: AtomicBool::new(false),
            evicted: AtomicBool::new(false),
            queue: StdMutex::default(),
            durable: watch::channel(Durable::default()).0,
            durable_sv: StdMutex::default(),
            poisoned: AtomicBool::new(false),
            held: StdMutex::new(None),
            durable_seq: AtomicI64::new(0),
            since_snapshot: AtomicUsize::new(0),
            since_bytes: AtomicUsize::new(0),
            gauge: StdMutex::new(Gauge::new(S::MAX_STATE_BYTES)),
        }
    }

    fn check_open(&self) -> Result<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err(Error::NotFound { what: S::KIND });
        }
        if self.evicted.load(Ordering::Acquire) {
            return Err(internal("evicted room used (one room per document)"));
        }
        if self.poisoned.load(Ordering::Acquire) {
            return Err(recovering());
        }
        Ok(())
    }

    // The write lock (behind another open's load, maybe) and this open's own load both end by `deadline`.
    async fn loaded_write(&self, deadline: Deadline) -> Result<WriteGuard<'_>> {
        let mut g = match self.doc.try_write() {
            Ok(g) => g,
            Err(_) => time::timeout_at(deadline, self.doc.write())
                .await
                .map_err(|elapsed| {
                    open_expired(
                        S::KIND,
                        self.id,
                        &format!("another open's load ({elapsed})"),
                    )
                })?,
        };
        self.check_open()?;
        if g.is_none() {
            let st = DocState::load(&self.ctx, self.id, deadline).await?;
            *lock(&self.durable_sv) = st.doc.transact().state_vector();
            lock(&self.held).clone_from(&st.held);
            self.durable_seq.store(st.last_seq, Ordering::Release);
            self.since_snapshot
                .store(st.loaded_updates, Ordering::Release);
            self.since_bytes.store(st.loaded_bytes.1, Ordering::Release);
            lock(&self.gauge).loaded(st.loaded_bytes.0);
            *g = Some(st);
        }
        Ok(g)
    }

    /// Runs `f` under the room's write lock, ordered against every apply.
    /// A permission flip lands between two applies, never during one.
    /// Returns the ticket of the last update accepted before it.
    pub async fn fence(&self, f: impl FnOnce()) -> u64 {
        let _ordered = self.doc.write().await;
        f();
        self.issued()
    }

    /// Seq of the last stored update (what derived content read at a flushed state reflects).
    pub fn durable_seq(&self) -> i64 {
        self.durable_seq.load(Ordering::Acquire)
    }

    /// Read guard over the loaded document (loads it on first use, answering `db_busy` past [`ROOM_LOAD_WAIT`]).
    pub async fn read(&self) -> Result<RwLockReadGuard<'_, DocState>> {
        self.touch();
        let deadline = self.ctx.loads.deadline();
        {
            let g = match self.doc.try_read() {
                Ok(g) => g,
                Err(_) => time::timeout_at(deadline, self.doc.read())
                    .await
                    .map_err(|elapsed| {
                        open_expired(
                            S::KIND,
                            self.id,
                            &format!("another open's load ({elapsed})"),
                        )
                    })?,
            };
            self.check_open()?;
            if let Ok(mapped) = RwLockReadGuard::try_map(g, Option::as_ref) {
                return Ok(mapped);
            }
        }
        let g = self.loaded_write(deadline).await?.downgrade();
        RwLockReadGuard::try_map(g, Option::as_ref).map_err(|unloaded| {
            drop(unloaded);
            internal("failed to load")
        })
    }

    /// Read guard over the document if it is loaded; never loads (safe while the caller holds a transaction).
    pub async fn read_loaded(&self) -> Result<Option<RwLockReadGuard<'_, DocState>>> {
        let g = self.doc.read().await;
        self.check_open()?;
        Ok(RwLockReadGuard::try_map(g, Option::as_ref).ok())
    }

    /// Runs `f` in one write transaction, then persists and broadcasts what it produced (not to `origin`).
    pub async fn transact<R>(
        self: &Arc<Self>,
        origin: u64,
        f: impl FnOnce(&mut TransactionMut<'_>) -> R,
    ) -> Result<R> {
        self.transact_as(origin, Author::default(), f).await
    }

    /// [`Room::transact`] with the update log row attributed to `author`; returns once the update is stored.
    pub async fn transact_as<R>(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        f: impl FnOnce(&mut TransactionMut<'_>) -> R,
    ) -> Result<R> {
        let done = self
            .apply_local(origin, author, Source::Server, |txn, _| f(txn))
            .await?;
        if let Some(t) = done.own {
            self.wait_durable(t, FLUSH_WAIT).await?;
        }
        Ok(done.out)
    }

    /// [`Room::transact_as`] answering `stored: false` when the update is not stored within [`FLUSH_WAIT`].
    /// It never answers `room_store_slow`; it adds the ticket for [`Room::settled`].
    /// A room closed before the store is a 404.
    pub async fn transact_stored<R>(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        f: impl FnOnce(&mut TransactionMut<'_>) -> R,
    ) -> Result<(R, Written)> {
        let done = self
            .apply_local(origin, author, Source::Server, |txn, _| f(txn))
            .await?;
        self.written(done).await
    }

    /// [`Room::transact_stored`] with the transaction on the blocking pool, so O(doc) work never holds a runtime
    /// thread; the room stays locked until `f` ends, even when the caller is gone.
    pub async fn transact_stored_blocking<R: Send + 'static>(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        f: impl FnOnce(&mut TransactionMut<'_>) -> R + Send + 'static,
    ) -> Result<(R, Written)> {
        self.touch();
        self.wait_space().await;
        drop(self.loaded_write(self.ctx.loads.deadline()).await?);
        let room = Arc::clone(self);
        let job = task::spawn_blocking(move || {
            let g = room.doc.blocking_write();
            room.check_open()?;
            room.apply_locked(g, (origin, author, Source::Server), |txn, _| f(txn))
        });
        let done = job
            .await
            .map_err(|e| internal(&format!("blocking transaction: {e}")))??;
        self.written(done).await
    }

    /// Runs `f` over the loaded document on the blocking pool (loading it first, as [`Room::read`] does).
    pub async fn read_blocking<R: Send + 'static>(
        self: &Arc<Self>,
        f: impl FnOnce(&Self, &DocState) -> R + Send + 'static,
    ) -> Result<R> {
        drop(self.read().await?);
        let room = Arc::clone(self);
        let job = task::spawn_blocking(move || {
            let g = room.doc.blocking_read();
            room.check_open()?;
            g.as_ref()
                .map(|st| f(&room, st))
                .ok_or_else(|| internal("not loaded"))
        });
        job.await
            .map_err(|e| internal(&format!("blocking read: {e}")))?
    }

    // Waits for a server transaction's update to be stored, at most FLUSH_WAIT (`stored: false` past it).
    async fn written<R>(&self, done: Done<R>) -> Result<(R, Written)> {
        let Some(t) = done.own else {
            return Ok((
                done.out,
                Written {
                    ticket: None,
                    stored: true,
                },
            ));
        };
        let stored = match time::timeout(FLUSH_WAIT, self.settled(t)).await {
            Ok(Settled::Stored) => true,
            Ok(Settled::Abandoned) => return Err(Error::NotFound { what: S::KIND }),
            Err(_) => false,
        };
        Ok((
            done.out,
            Written {
                ticket: Some(t),
                stored,
            },
        ))
    }

    /// Waits, with no time limit, until update `ticket` is stored.
    /// Or until the writer gives it up because the room closed first.
    /// A store already running when it closes still counts as stored.
    pub async fn settled(&self, ticket: u64) -> Settled {
        let mut rx = self.durable.subscribe();
        match rx
            .wait_for(|d| d.stored >= ticket || d.abandoned >= ticket)
            .await
        {
            Ok(d) if d.stored >= ticket => Settled::Stored,
            _ => Settled::Abandoned,
        }
    }

    // Applies, broadcasts and queues under the room lock with no await in between (cancellation-safe).
    async fn apply_local<R>(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        source: Source,
        f: impl FnOnce(&mut TransactionMut<'_>, &Depths) -> R,
    ) -> Result<Done<R>> {
        self.touch();
        self.wait_space().await;
        let g = self.loaded_write(self.ctx.loads.deadline()).await?;
        self.apply_locked(g, (origin, author, source), f)
    }

    // `apply_local` once its write guard `g` is held: no await from here to the end.
    fn apply_locked<R>(
        self: &Arc<Self>,
        mut g: WriteGuard<'_>,
        (origin, author, source): (u64, Author, Source),
        f: impl FnOnce(&mut TransactionMut<'_>, &Depths) -> R,
    ) -> Result<Done<R>> {
        let st = loaded(&mut g)?;
        if let Some(reason) = &st.held {
            return Err(room_held(reason));
        }
        let before =
            (source == Source::Server).then(|| lock(&self.gauge).before_server(&st.doc.transact()));
        let out = panic::catch_unwind(AssertUnwindSafe(|| {
            f(&mut st.doc.transact_mut(), &st.depths)
        }));
        let Ok(out) = out else {
            drop(g);
            self.poison(origin);
            return Err(internal("transaction panicked"));
        };
        let Some(update) = st.take_produced() else {
            return Ok(Done {
                out,
                own: None,
                latest: self.issued(),
            });
        };
        if let Err(e) = self.admit_produced(st, &update, before) {
            drop(g);
            self.poison(origin);
            return Err(e);
        }
        let ticket = self.publish(st, origin, author, update);
        drop(g);
        Ok(Done {
            out,
            own: Some(ticket),
            latest: ticket,
        })
    }

    // The depth index records what a transaction produced; a server write must not grow the page past its bound
    // (`before`: its size before the write). Refused, the room reloads: nothing was relayed or queued.
    fn admit_produced(
        &self,
        st: &mut DocState,
        update: &[u8],
        before: Option<usize>,
    ) -> Result<()> {
        if let Err(refusal) = st.depths.record(update) {
            tracing::error!(kind = S::KIND, id = %self.id, ?refusal, "a transaction produced what the depth index refuses");
            return Err(produced_refusal(&refusal));
        }
        let mut gauge = lock(&self.gauge);
        let Some(before) = before else {
            gauge.grew(update.len());
            return Ok(());
        };
        gauge.admit_produced(&st.doc.transact(), update, before)
    }

    // Relays and queues what a transaction produced (under the room lock); returns its ticket.
    fn publish(
        self: &Arc<Self>,
        st: &DocState,
        origin: u64,
        author: Author,
        update: Vec<u8>,
    ) -> u64 {
        let sv = st.doc.transact().state_vector();
        let msg = Message::Sync(SyncMessage::Update(update.clone())).encode_v1();
        drop(self.tx.send(Frame::Data {
            origin,
            bytes: Bytes::from(msg),
            echo: false,
        }));
        self.announce_near();
        self.enqueue(Queued {
            update,
            author,
            sv,
            ticket: 0,
        })
    }

    // Tells `?ack=1` sockets when the document just reached the near-full mark (message 103).
    fn announce_near(&self) {
        if let Some((bytes, limit)) = lock(&self.gauge).take_signal() {
            drop(self.tx.send(Frame::Near(near_full_message(bytes, limit))));
        }
    }

    fn enqueue(self: &Arc<Self>, mut item: Queued) -> u64 {
        let mut q = lock(&self.queue);
        q.issued += 1;
        item.ticket = q.issued;
        q.bytes += item.update.len();
        QUEUED_BYTES.fetch_add(item.update.len(), Ordering::AcqRel);
        q.items.push(item);
        let start = !mem::replace(&mut q.writing, true);
        let ticket = q.issued;
        drop(q);
        if start {
            drop(tokio::spawn(write_queue(Arc::clone(self))));
        }
        ticket
    }

    // Waits while this room's or the process's queue is over its byte bound (a flooding socket is not read).
    async fn wait_space(&self) {
        loop {
            let freed = FREED.notified();
            tokio::pin!(freed);
            freed.as_mut().enable();
            let full = QUEUED_BYTES.load(Ordering::Acquire) >= MAX_TOTAL_QUEUE_BYTES;
            if !full && lock(&self.queue).bytes < MAX_QUEUE_BYTES {
                return;
            }
            freed.await;
        }
    }

    /// Waits until update `ticket` is stored (error when `wait` passes first; the update is still stored later).
    pub async fn wait_durable(&self, ticket: u64, wait: Duration) -> Result<()> {
        let mut rx = self.durable.subscribe();
        match time::timeout(wait, rx.wait_for(|d| d.stored >= ticket)).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(_)) => Err(internal("room dropped")),
            Err(_) => Err(Error::Domain {
                status: http::StatusCode::SERVICE_UNAVAILABLE,
                code: "room_store_slow",
                message: "the document store is slow; the change is applied but not yet stored"
                    .into(),
                hint: "The change is applied and live; do not send it again. Re-read the canvas in a moment.",
            }),
        }
    }

    /// Waits until everything applied so far is stored.
    pub async fn wait_flushed(&self, wait: Duration) -> Result<()> {
        let issued = lock(&self.queue).issued;
        self.wait_durable(issued, wait).await
    }

    /// The ticket of the latest applied update (read under the room guard: it matches what that guard shows).
    pub fn issued(&self) -> u64 {
        lock(&self.queue).issued
    }

    // One round of the writer: the whole queue, stored in one round trip (retried), then acks and compaction.
    async fn store_round(self: &Arc<Self>, batch: Vec<Queued>) {
        let bytes: usize = batch.iter().map(|q| q.update.len()).sum();
        let rows = runs(&batch);
        match self.append_until_stored(&rows).await {
            Some(seq) => self.landed(&batch, seq, &rows).await,
            None => self.abandon(&batch),
        }
        let mut q = lock(&self.queue);
        q.bytes = q.bytes.saturating_sub(bytes);
        drop(q);
        QUEUED_BYTES.fetch_sub(bytes, Ordering::AcqRel);
        FREED.notify_waiters();
    }

    // Retries until stored (None: the document was deleted meanwhile); a lasting failure closes every peer once.
    async fn append_until_stored(&self, rows: &[(Vec<u8>, Author)]) -> Option<i64> {
        let backoff = iter::once(0)
            .chain(RETRY_BACKOFF_MS.iter().copied())
            .map(Duration::from_millis);
        for (n, pause) in backoff.chain(iter::repeat(RETRY_EVERY)).enumerate() {
            time::sleep(pause).await;
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            match self.ctx.store.append_batch(self.id, rows).await {
                Ok(seq) => return Some(seq),
                Err(e) if n == RETRY_BACKOFF_MS.len() => self.store_failing(&e),
                Err(e) => {
                    tracing::warn!(kind = S::KIND, id = %self.id, error = %e, "storing room updates failed");
                }
            }
        }
        None
    }

    // Memory is ahead of the log for longer than the backoff: say so (peers resync and resend) and keep retrying.
    fn store_failing(&self, e: &Error) {
        tracing::error!(kind = S::KIND, id = %self.id, error = %e, "room updates not stored yet: closing peers");
        self.kick(None, close::SERVER_ERROR, "server error");
    }

    // The room closed before `batch` was stored: whoever waits on its tickets hears they never will be.
    fn abandon(&self, batch: &[Queued]) {
        let Some(last) = batch.last() else { return };
        self.durable
            .send_modify(|d| d.abandoned = d.abandoned.max(last.ticket));
    }

    async fn landed(self: &Arc<Self>, batch: &[Queued], seq: i64, rows: &[(Vec<u8>, Author)]) {
        self.durable_seq.fetch_max(seq, Ordering::AcqRel);
        self.since_snapshot.fetch_add(rows.len(), Ordering::AcqRel);
        self.since_bytes
            .fetch_add(rows.iter().map(|r| r.0.len()).sum(), Ordering::AcqRel);
        let Some(last) = batch.last() else { return };
        self.durable
            .send_modify(|d| d.stored = d.stored.max(last.ticket));
        self.acknowledge(&last.sv);
        self.maybe_compact().await;
        self.notify_update();
    }

    // Every ?ack=1 socket hears the stored vector once per flush that advanced it.
    // That includes a sender that reconnected and resent a no-op.
    fn acknowledge(&self, sv: &StateVector) {
        let mut durable = lock(&self.durable_sv);
        if !advanced(sv, &durable) {
            return;
        }
        *durable = sv.clone();
        drop(durable);
        drop(self.tx.send(Frame::Durable(self.durable_message())));
    }

    /// The durable acknowledgement: y-protocol message [`DURABLE_TAG`] with the stored state vector.
    pub fn durable_message(&self) -> Bytes {
        Bytes::from(Message::Custom(DURABLE_TAG, lock(&self.durable_sv).encode_v1()).encode_v1())
    }

    /// The count of stored tickets as it moves (count acknowledgements wait on it).
    pub(crate) fn stored_rx(&self) -> watch::Receiver<Durable> {
        self.durable.subscribe()
    }

    /// The near-full signal (message 103) while the document is at or past the mark.
    pub fn near_message(&self) -> Option<Bytes> {
        lock(&self.gauge)
            .near_now()
            .map(|(bytes, limit)| near_full_message(bytes, limit))
    }

    /// The document's compacted size as the room estimates it (exact after a compaction).
    pub fn state_bytes(&self) -> usize {
        lock(&self.gauge).bytes()
    }

    // A transaction panicked or produced what the index cannot place.
    // Every peer but `spare` leaves.
    // Nobody uses the room until what was queued before is stored.
    // Then the document reloads from the store.
    fn poison(self: &Arc<Self>, spare: u64) {
        self.poisoned.store(true, Ordering::Release);
        tracing::warn!(kind = S::KIND, id = %self.id, "room document out of step: reloading");
        drop(self.tx.send(Frame::Kick {
            person: None,
            spare,
            code: close::SERVER_ERROR,
            reason: "server error",
        }));
        let room = Arc::clone(self);
        drop(tokio::spawn(async move {
            while room.wait_flushed(FLUSH_WAIT).await.is_err()
                && !room.closed.load(Ordering::Acquire)
            {}
            *room.doc.write().await = None;
            room.poisoned.store(false, Ordering::Release);
        }));
    }

    // The snapshot is taken after the rows up to `upto` were applied, so it holds them and maybe more.
    #[expect(
        clippy::cognitive_complexity,
        reason = "ported verbatim from Folio; one ordered protocol step per branch"
    )]
    async fn maybe_compact(&self) {
        let skip = self.poisoned.load(Ordering::Acquire) || self.held().is_some();
        if !self.compaction_due() || skip {
            return;
        }
        let upto = self.durable_seq();
        let snapshot = {
            let g = self.doc.read().await;
            let Some(st) = g.as_ref() else { return };
            let state = st
                .doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default());
            lock(&self.gauge).rebase(state.len());
            state
        };
        self.announce_near();
        match self.ctx.store.compact(self.id, upto, &snapshot).await {
            Ok(deleted) => {
                tracing::debug!(kind = S::KIND, id = %self.id, deleted, "room compacted");
                self.since_snapshot.store(0, Ordering::Release);
                self.since_bytes.store(0, Ordering::Release);
            }
            Err(e) => {
                tracing::warn!(kind = S::KIND, id = %self.id, error = %e, "room compaction failed");
            }
        }
    }

    // Every COMPACT_EVERY rows, and for a bounded document every half bound of stored bytes.
    fn compaction_due(&self) -> bool {
        let bytes = self.since_bytes.load(Ordering::Acquire);
        let by_bytes = compact_bytes(S::MAX_STATE_BYTES).is_some_and(|at| bytes >= at);
        by_bytes || self.since_snapshot.load(Ordering::Acquire) >= COMPACT_EVERY
    }

    /// Applies a client's lib0-v1 update; a malformed one is a 400 (close 1007 on a socket).
    pub async fn apply_remote(self: &Arc<Self>, origin: u64, update: &[u8]) -> Result<Applied> {
        self.apply_remote_as(origin, Author::default(), update)
            .await
    }

    /// [`Room::apply_remote`] attributed to `author`.
    pub async fn apply_remote_as(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        update: &[u8],
    ) -> Result<Applied> {
        self.apply_remote_batch(origin, author, &[update]).await
    }

    /// [`Room::apply_remote_batch`] that applies nothing unless `gate` is set when the room lock is held.
    pub async fn apply_remote_gated(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        updates: &[&[u8]],
        gate: &AtomicBool,
    ) -> Result<Applied> {
        let apply = |txn: &mut TransactionMut<'_>, depths: &Depths| {
            if gate.load(Ordering::Acquire) {
                self.apply_peer(txn, depths, updates)
            } else {
                Ok(Applied::default())
            }
        };
        self.apply_local(origin, author, Source::Peer, apply)
            .await?
            .out
    }

    /// [`Room::apply_remote_gated`] for a socket that counts its messages.
    /// It also returns the ticket that stores the batch and what the socket sent that the document still lacks.
    /// `owed` is what earlier batches still lacked.
    #[expect(
        clippy::too_many_arguments,
        reason = "ported verbatim from Folio; each argument is a distinct room input"
    )]
    pub async fn take_remote(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        updates: &[&[u8]],
        gate: &AtomicBool,
        owed: StateVector,
    ) -> Result<Taken> {
        let apply = |txn: &mut TransactionMut<'_>,
                     depths: &Depths|
         -> Result<Option<(Applied, StateVector)>> {
            if !gate.load(Ordering::Acquire) {
                return Ok(None);
            }
            let applied = self.apply_peer(txn, depths, updates)?;
            Ok(Some((applied, lacking(txn, owed, updates, applied))))
        };
        let done = self
            .apply_local(origin, author, Source::Peer, apply)
            .await?;
        let Some((applied, owed)) = done.out? else {
            return Ok(Taken::default());
        };
        Ok(Taken {
            applied,
            ticket: Some(done.latest),
            owed,
        })
    }

    // A peer's updates: nesting and size admitted before anything is applied.
    fn apply_peer(
        &self,
        txn: &mut TransactionMut<'_>,
        depths: &Depths,
        updates: &[&[u8]],
    ) -> Result<Applied> {
        apply_all(txn, depths, updates, |txn| {
            lock(&self.gauge).admit(txn, updates)
        })
    }

    /// Applies a peer's queued updates in one transaction: one log row, one broadcast.
    /// A backlog drains at the speed of the store, not one round trip per keystroke.
    pub async fn apply_remote_batch(
        self: &Arc<Self>,
        origin: u64,
        author: Author,
        updates: &[&[u8]],
    ) -> Result<Applied> {
        self.apply_local(origin, author, Source::Peer, |txn, depths| {
            self.apply_peer(txn, depths, updates)
        })
        .await?
        .out
    }

    /// The `SyncStep2` reply to a client's `SyncStep1`.
    pub async fn sync_step2(&self, sv: &StateVector) -> Result<Vec<u8>> {
        let g = self.read().await?;
        let update = g.doc.transact().encode_state_as_update_v1(sv);
        Ok(Message::Sync(SyncMessage::SyncStep2(update)).encode_v1())
    }

    /// Our `SyncStep1` (state vector): the peer answers with what we lack.
    pub async fn sync_step1(&self) -> Result<Vec<u8>> {
        let sv = self.read().await?.doc.transact().state_vector();
        Ok(Message::Sync(SyncMessage::SyncStep1(sv)).encode_v1())
    }

    /// What a new peer is sent before anything it says is read.
    /// First our `SyncStep1`, then the durable acknowledgement when it asked (`ack`), then the awareness states.
    /// The acknowledgement always precedes our `SyncStep2`; the awareness states go only if anyone is present.
    #[expect(
        clippy::fn_params_excessive_bools,
        reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
    )]
    pub async fn greeting(&self, ack: bool) -> Result<Vec<Bytes>> {
        let sv = self.read().await?.doc.transact().state_vector();
        let mut out = vec![Bytes::from(
            Message::Sync(SyncMessage::SyncStep1(sv)).encode_v1(),
        )];
        out.extend(ack.then(|| self.durable_message()));
        out.extend(self.near_message().filter(|_| ack));
        out.extend(self.awareness_message().map(Bytes::from));
        Ok(out)
    }

    /// The current awareness states as one message (`None` when empty).
    pub fn awareness_message(&self) -> Option<Vec<u8>> {
        let a = lock(&self.awareness);
        let update = a.update().ok()?;
        (!update.clients.is_empty()).then(|| Message::Awareness(update).encode_v1())
    }

    /// Applies peer `origin`'s awareness update and relays the changed states to everyone.
    pub fn apply_awareness(
        &self,
        origin: u64,
        update: AwarenessUpdate,
        controlled: &mut HashSet<ClientID>,
    ) -> Result<()> {
        let new_ids = update
            .clients
            .keys()
            .filter(|id| !controlled.contains(id))
            .count();
        if controlled.len() + new_ids > MAX_AWARENESS_CLIENTS_PER_PEER {
            return Err(bad_update(
                "too many awareness clients on one connection".into(),
            ));
        }
        if let Some(msg) = self.merge_awareness(update, controlled)? {
            drop(self.tx.send(Frame::Data {
                origin,
                bytes: Bytes::from(msg),
                echo: true,
            }));
        }
        Ok(())
    }

    fn merge_awareness(
        &self,
        update: AwarenessUpdate,
        controlled: &mut HashSet<ClientID>,
    ) -> Result<Option<Vec<u8>>> {
        let mut a = lock(&self.awareness);
        let summary = a
            .apply_update_summary(update)
            .map_err(|e| bad_update(format!("invalid awareness update: {e}")))?;
        let Some(summary) = summary else {
            return Ok(None);
        };
        controlled.extend(summary.added.iter().chain(&summary.updated).copied());
        for id in &summary.removed {
            controlled.remove(id);
        }
        Ok(a.update_with_clients(summary.all_changes())
            .ok()
            .map(|u| Message::Awareness(u).encode_v1()))
    }

    /// Whether a client's awareness state is present (it belongs to the peer that set it).
    pub fn has_presence(&self, client: ClientID) -> bool {
        lock(&self.awareness)
            .state::<serde_json::Value>(client)
            .is_some()
    }

    /// Registers a peer and returns its broadcast receiver.
    pub fn join(&self) -> broadcast::Receiver<Frame> {
        self.peers.fetch_add(1, Ordering::AcqRel);
        self.touch();
        self.tx.subscribe()
    }

    /// Unregisters a peer: clears the awareness states it controlled (telling the others).
    pub fn leave(&self, origin: u64, controlled: &HashSet<ClientID>) {
        if let Some(msg) = self.forget_awareness(controlled) {
            drop(self.tx.send(Frame::Data {
                origin,
                bytes: Bytes::from(msg),
                echo: false,
            }));
        }
        self.peers.fetch_sub(1, Ordering::AcqRel);
        self.touch();
    }

    fn forget_awareness(&self, controlled: &HashSet<ClientID>) -> Option<Vec<u8>> {
        if controlled.is_empty() {
            return None;
        }
        let mut a = lock(&self.awareness);
        for id in controlled {
            a.remove_state(*id);
        }
        a.update_with_clients(controlled.iter().copied())
            .ok()
            .map(|u| Message::Awareness(u).encode_v1())
    }

    /// Asks every peer of `person` (or every peer) to disconnect.
    pub fn kick(&self, person: Option<Uuid>, code: u16, reason: &'static str) {
        drop(self.tx.send(Frame::Kick {
            person,
            spare: 0,
            code,
            reason,
        }));
    }

    /// Why the room is read-only, once loaded (held rooms stay loaded, so this is a cheap check).
    pub fn held(&self) -> Option<String> {
        lock(&self.held).clone()
    }

    pub fn peer_count(&self) -> usize {
        self.peers.load(Ordering::Acquire)
    }

    // Records activity and makes sure an eviction check is pending.
    fn touch(&self) {
        *lock(&self.last_active) = Instant::now();
        if self.evict_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        match runtime::Handle::try_current() {
            Ok(rt) => drop(rt.spawn(evict_loop(Weak::clone(&self.ctx.registry), self.id))),
            Err(_) => self.evict_scheduled.store(false, Ordering::Release),
        }
    }

    fn idle_for(&self) -> Duration {
        lock(&self.last_active).elapsed()
    }

    // `None` = publish now; `Some(wait)` = schedule the one trailing publish; skip when one is pending.
    #[expect(
        clippy::option_option,
        reason = "outer None = not looked up, inner None = absent"
    )]
    fn throttle_delay(&self) -> Option<Option<Duration>> {
        let now = Instant::now();
        let mut t = lock(&self.throttle);
        let Some(last) = t.last.filter(|l| now.duration_since(*l) < EVENT_THROTTLE) else {
            t.last = Some(now);
            return Some(None);
        };
        if mem::replace(&mut t.trailing, true) {
            return None;
        }
        Some(Some(
            EVENT_THROTTLE.saturating_sub(now.duration_since(last)),
        ))
    }

    fn notify_update(self: &Arc<Self>) {
        let Some(delay) = self.throttle_delay() else {
            return;
        };
        let (store, id, weak) = (Arc::clone(&self.ctx.store), self.id, Arc::downgrade(self));
        tokio::spawn(async move {
            if let Some(delay) = delay {
                time::sleep(delay).await;
                if let Some(room) = weak.upgrade() {
                    *lock(&room.throttle) = Throttle {
                        last: Some(Instant::now()),
                        trailing: false,
                    };
                }
            }
            let Some(room) = weak.upgrade() else { return };
            if let Err(e) = store.on_update(room).await {
                tracing::warn!(kind = S::KIND, %id, error = %e, "publishing a room update failed");
            }
        });
    }

    /// The store behind this room.
    pub fn store(&self) -> &S {
        &self.ctx.store
    }
}

async fn evict_loop<S: RoomStore>(registry: Weak<Rooms<S>>, id: Uuid) {
    let mut wait = IDLE_EVICT;
    loop {
        time::sleep(wait).await;
        let Some(rooms) = registry.upgrade() else {
            return;
        };
        match rooms.try_evict(id, false) {
            Evict::Done => return,
            Evict::Busy(remaining) => wait = remaining.max(Duration::from_secs(1)),
        }
    }
}

enum Evict {
    Done,
    Busy(Duration),
}

/// Live room counters.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
pub struct RoomsMetrics {
    pub rooms: usize,
    pub peers: usize,
}

/// One hub's room registry.
pub struct Rooms<S: RoomStore = DocsStore> {
    map: StdMutex<HashMap<Uuid, Arc<Room<S>>>>,
    store: Arc<S>,
    loads: Arc<Loads>,
}

impl<S: RoomStore> fmt::Debug for Rooms<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Rooms").finish_non_exhaustive()
    }
}

impl<S: RoomStore> Rooms<S> {
    /// A registry with room-load permits of its own (tests; the server shares one set, see [`Rooms::with_loads`]).
    #[expect(
        clippy::as_conversions,
        reason = "checked lossless here, ported verbatim from Folio"
    )]
    pub fn new(store: S) -> Arc<Self> {
        Self::with_loads(store, Permits::new("room_load", ROOM_LOAD_PERMITS as usize))
    }

    /// A registry whose rooms read their stored rows under `permits` (the process's `budget.room_load`).
    pub fn with_loads(store: S, permits: Permits) -> Arc<Self> {
        let wait_ms = AtomicU64::new(u64::try_from(ROOM_LOAD_WAIT.as_millis()).unwrap_or(u64::MAX));
        let loads = Arc::new(Loads { permits, wait_ms });
        Arc::new(Self {
            map: StdMutex::default(),
            store: Arc::new(store),
            loads,
        })
    }

    /// The permits room loads take (shared with the other room kinds of the process).
    pub fn load_permits(&self) -> &Permits {
        &self.loads.permits
    }

    /// How long one open may take before it answers `db_busy` (default [`ROOM_LOAD_WAIT`]; tests shorten it).
    pub fn set_load_wait(&self, wait: Duration) {
        self.loads.wait_ms.store(
            u64::try_from(wait.as_millis()).unwrap_or(u64::MAX),
            Ordering::Release,
        );
    }

    /// The room for `id`, created (unloaded) when needed.
    pub fn get(self: &Arc<Self>, id: Uuid) -> Arc<Room<S>> {
        let loads = Arc::clone(&self.loads);
        let ctx = RoomCtx {
            store: Arc::clone(&self.store),
            registry: Arc::downgrade(self),
            loads,
        };
        Arc::clone(
            lock(&self.map)
                .entry(id)
                .or_insert_with(|| Arc::new(Room::new(id, ctx))),
        )
    }

    /// The store behind every room of this registry.
    pub fn store(&self) -> &S {
        &self.store
    }

    /// The room for `id` if it is in memory.
    pub fn peek(&self, id: Uuid) -> Option<Arc<Room<S>>> {
        lock(&self.map).get(&id).cloned()
    }

    // Only the registry may hold a reference: `strong_count == 1` under its lock means nobody is mid-write.
    #[expect(
        clippy::fn_params_excessive_bools,
        reason = "ported verbatim from Folio; the flags mirror the y-protocol bits"
    )]
    fn try_evict(&self, id: Uuid, force: bool) -> Evict {
        let mut map = lock(&self.map);
        let Some(room) = map.get(&id) else {
            return Evict::Done;
        };
        let idle = room.idle_for();
        let unused = Arc::strong_count(room) == 1 && room.peer_count() == 0;
        if !unused || (!force && room.held().is_some()) {
            return Evict::Busy(IDLE_EVICT);
        }
        if force || idle >= IDLE_EVICT {
            room.evicted.store(true, Ordering::Release);
            map.remove(&id);
            return Evict::Done;
        }
        Evict::Busy(IDLE_EVICT.saturating_sub(idle))
    }

    /// Removes a room for good (document deleted) and disconnects its peers (close 4404).
    pub fn close(&self, id: Uuid) {
        if let Some(room) = lock(&self.map).remove(&id) {
            room.closed.store(true, Ordering::Release);
            room.kick(None, close::DELETED, S::DELETED);
        }
    }

    /// Every room in memory (for access re-checks).
    pub fn all(&self) -> Vec<Arc<Room<S>>> {
        lock(&self.map).values().cloned().collect()
    }

    /// Disconnects `person`'s peers from room `id` (membership revoked, close 4403).
    pub fn kick_person(&self, id: Uuid, person: Uuid) {
        if let Some(room) = self.peek(id) {
            room.kick(Some(person), close::REVOKED, "access revoked");
        }
    }

    /// Waits (at most `wait` in all) until every room's queue is stored: shutdown must not lose typing. Peers
    /// still reading what was sent before the shutdown close ([`SHUTDOWN_DRAIN`]) are waited for first.
    pub async fn flush_all(&self, wait: Duration) {
        let all: Vec<Arc<Room<S>>> = lock(&self.map).values().cloned().collect();
        let leave_by = Instant::now() + SHUTDOWN_ACK_WAIT + SHUTDOWN_DRAIN + Duration::from_secs(1);
        while all.iter().any(|r| r.peer_count() > 0) && Instant::now() < leave_by {
            time::sleep(Duration::from_millis(20)).await;
        }
        let flushes = all.iter().map(|room| async move {
            if let Err(e) = room.wait_flushed(wait).await {
                tracing::error!(kind = S::KIND, id = %room.id, error = %e, "room not flushed at shutdown");
            }
        });
        future::join_all(flushes).await;
    }

    /// Graceful shutdown: every peer is told the server is going away (1001); then [`Rooms::flush_all`].
    pub fn close_all(&self) {
        let all: Vec<Arc<Room<S>>> = lock(&self.map).values().cloned().collect();
        for room in all {
            room.kick(None, close::GOING_AWAY, "server shutting down");
        }
    }

    pub fn metrics(&self) -> RoomsMetrics {
        let map = lock(&self.map);
        RoomsMetrics {
            rooms: map.len(),
            peers: map.values().map(|r| r.peer_count()).sum(),
        }
    }

    /// Evicts `id` now if no peer or request uses it; true when it is out of memory afterwards.
    pub fn evict_now(&self, id: Uuid) -> bool {
        matches!(self.try_evict(id, true), Evict::Done)
    }
}
