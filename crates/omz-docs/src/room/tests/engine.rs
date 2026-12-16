//! The shared room engine on an in-memory store that can hold or fail writes: applying never waits for the store,
//! a lost write resets the room and closes every peer, the log replays to the room, one room per document.
#![expect(
    clippy::absolute_paths,
    clippy::as_conversions,
    clippy::assert_is_empty,
    clippy::map_unwrap_or,
    clippy::range_plus_one,
    clippy::unused_async_trait_impl,
    reason = "test module ported verbatim from Folio's room tests"
)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::room::store::Stored;
use crate::room::{Author, Frame, MAX_QUEUE_BYTES, Room, RoomStore, Rooms, SERVER_ORIGIN};
use tokio::sync::{Notify, RwLock, broadcast};
use uuid::Uuid;
use yrs::updates::decoder::Decode as _;
use yrs::{
    Doc, GetString as _, ReadTxn as _, StateVector, Text as _, Transact as _, Update, WriteTxn as _,
};

#[derive(Default)]
struct Mem {
    snapshot: Option<(i64, Vec<u8>)>,
    updates: Vec<(i64, Vec<u8>)>,
    seq: i64,
    compactions: usize,
    rounds: usize,
}

/// A store that keeps rows in memory; `hold` blocks writes while held, `fail` makes them fail.
#[derive(Clone, Default)]
struct MemStore {
    mem: Arc<Mutex<Mem>>,
    hold: Arc<RwLock<()>>,
    fail: Arc<AtomicBool>,
    entered: Arc<Notify>,
}

impl RoomStore for MemStore {
    const KIND: &'static str = "mem";
    const DELETED: &'static str = "gone";

    async fn load(&self, _id: Uuid, _within: Duration) -> omz_core::Result<Stored> {
        let m = self.mem.lock().unwrap();
        Ok(Stored {
            snapshot: m.snapshot.clone(),
            updates: m.updates.clone(),
        })
    }

    async fn append_batch(&self, _id: Uuid, rows: &[(Vec<u8>, Author)]) -> omz_core::Result<i64> {
        self.entered.notify_one();
        let _held = self.hold.read().await;
        if self.fail.load(Ordering::Acquire) {
            return Err(crate::room::internal("injected store failure"));
        }
        let mut m = self.mem.lock().unwrap();
        m.rounds += 1;
        for (u, _) in rows {
            m.seq += 1;
            let seq = m.seq;
            m.updates.push((seq, u.clone()));
        }
        Ok(m.seq)
    }

    async fn compact(&self, _id: Uuid, upto: i64, state: &[u8]) -> omz_core::Result<u64> {
        let mut m = self.mem.lock().unwrap();
        let before = m.updates.len();
        m.snapshot = Some((upto, state.to_vec()));
        m.updates.retain(|(s, _)| *s > upto);
        m.compactions += 1;
        Ok((before - m.updates.len()) as u64)
    }

    async fn on_update(&self, _room: Arc<Room<Self>>) -> omz_core::Result<()> {
        Ok(())
    }
}

/// What the stored snapshot + log replay to: (text, state vector).
fn replayed(store: &MemStore) -> (String, StateVector) {
    let doc = Doc::new();
    let m = store.mem.lock().unwrap();
    let mut txn = doc.transact_mut();
    for (_, blob) in m.snapshot.iter().chain(m.updates.iter()) {
        txn.apply_update(Update::decode_v1(blob).unwrap()).unwrap();
    }
    let text = txn.get_or_insert_text("t").get_string(&txn);
    (text, txn.state_vector())
}

async fn in_room(room: &Arc<Room<MemStore>>) -> (String, StateVector) {
    let g = room.read().await.unwrap();
    let txn = g.doc().transact();
    let text = txn
        .get_text("t")
        .map(|t| t.get_string(&txn))
        .unwrap_or_default();
    (text, txn.state_vector())
}

/// One client typing into text `t`: each call returns the update of one more character.
struct Typist(Doc);

impl Typist {
    fn new(id: u64) -> Self {
        Self(Doc::with_client_id(id))
    }

    fn key(&self, s: &str) -> Vec<u8> {
        let before = self.0.transact().state_vector();
        let mut txn = self.0.transact_mut();
        let t = txn.get_or_insert_text("t");
        let at = t.len(&txn);
        t.insert(&mut txn, at, s);
        drop(txn);
        self.0.transact().encode_state_as_update_v1(&before)
    }
}

fn setup() -> (MemStore, Arc<Rooms<MemStore>>, Arc<Room<MemStore>>) {
    let store = MemStore::default();
    let rooms = Rooms::new(store.clone());
    let room = rooms.get(Uuid::now_v7());
    (store, rooms, room)
}

fn kicked(rx: &mut broadcast::Receiver<Frame>) -> Option<u16> {
    while let Ok(f) = rx.try_recv() {
        if let Frame::Kick {
            person: None, code, ..
        } = f
        {
            return Some(code);
        }
    }
    None
}

#[tokio::test]
async fn reading_and_applying_never_wait_for_the_store() {
    let (store, rooms, room) = setup();
    let mut rx = room.join();
    let a = Typist::new(1);
    let held = store.hold.write().await;
    let t0 = std::time::Instant::now();
    for i in 0..200 {
        room.apply_remote(7, &a.key(&format!("{}", i % 10)))
            .await
            .unwrap();
    }
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "applying waited for the store: {:?}",
        t0.elapsed()
    );
    let mut seen = 0;
    while let Ok(Frame::Data { .. }) = rx.try_recv() {
        seen += 1;
    }
    assert_eq!(
        seen, 200,
        "every update was broadcast while the store was held"
    );
    assert!(store.mem.lock().unwrap().updates.is_empty());
    drop(held);
    rooms.flush_all(Duration::from_secs(10)).await;
    let m = store.mem.lock().unwrap().rounds;
    assert!(
        m < 10,
        "the backlog was stored in a few rounds, not one per update: {m}"
    );
    assert_eq!(
        replayed(&store),
        in_room(&room).await,
        "flushed (as at shutdown): the log replays to the room"
    );
}

#[tokio::test]
async fn a_failing_store_closes_every_peer_and_never_drops_a_write() {
    let (store, _rooms, room) = setup();
    let mut rx = room.join();
    let a = Typist::new(1);
    room.apply_remote(7, &a.key("kept")).await.unwrap();
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    store.fail.store(true, Ordering::Release);
    room.apply_remote(7, &a.key(" and kept")).await.unwrap();
    assert!(
        room.wait_flushed(Duration::from_secs(8)).await.is_err(),
        "not stored while the store fails"
    );
    assert_eq!(
        kicked(&mut rx),
        Some(1011),
        "every peer is told (closed to resync)"
    );
    store.fail.store(false, Ordering::Release);
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    assert_eq!(in_room(&room).await.0, "kept and kept");
    assert_eq!(
        replayed(&store),
        in_room(&room).await,
        "the write accepted during the outage was stored"
    );
}

#[tokio::test]
async fn a_cancelled_write_still_lands() {
    let (store, _rooms, room) = setup();
    let mut rx = room.join();
    let held = store.hold.write().await;
    let entered = store.entered.notified();
    let r = Arc::clone(&room);
    let task = tokio::spawn(async move {
        r.transact(SERVER_ORIGIN, |txn| {
            let t = txn.get_or_insert_text("t");
            t.insert(txn, 0, "server write");
        })
        .await
    });
    entered.await;
    task.abort();
    drop(held);
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    assert!(
        matches!(rx.try_recv(), Ok(Frame::Data { .. })),
        "it was broadcast"
    );
    assert_eq!(
        replayed(&store).0,
        "server write",
        "and stored, though its caller went away"
    );
    assert_eq!(replayed(&store), in_room(&room).await);
}

#[tokio::test]
async fn the_log_always_replays_to_the_room() {
    let (store, _rooms, room) = setup();
    let (a, b) = (Typist::new(1), Typist::new(2));
    let authors = [
        Author {
            person: Some(Uuid::now_v7()),
            ..Author::default()
        },
        Author::default(),
    ];
    for round in 0..450_u64 {
        let ups: Vec<Vec<u8>> = (0..(round % 3 + 1))
            .map(|i| if i % 2 == 0 { a.key("a") } else { b.key("b") })
            .collect();
        let refs: Vec<&[u8]> = ups.iter().map(Vec::as_slice).collect();
        let author = authors[usize::from(round % 2 == 0)];
        room.apply_remote_batch(round % 3 + 1, author, &refs)
            .await
            .unwrap();
        if round % 10 == 9 {
            room.wait_flushed(Duration::from_secs(10)).await.unwrap();
            assert_eq!(replayed(&store), in_room(&room).await, "round {round}");
        }
    }
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    assert_eq!(replayed(&store), in_room(&room).await);
    assert!(
        store.mem.lock().unwrap().compactions >= 1,
        "compaction ran and still replays"
    );
}

#[tokio::test]
async fn a_full_queue_backpressures_writers() {
    let (store, _rooms, room) = setup();
    let a = Typist::new(1);
    let big = "x".repeat(1 << 20);
    let held = store.hold.write().await;
    for _ in 0..MAX_QUEUE_BYTES / (1 << 20) {
        room.apply_remote(7, &a.key(&big)).await.unwrap();
    }
    let blocked = tokio::time::timeout(
        Duration::from_millis(300),
        room.apply_remote(7, &a.key(&big)),
    )
    .await;
    assert!(
        blocked.is_err(),
        "a writer past the queue bound waits (the socket is not read meanwhile)"
    );
    drop(held);
    room.apply_remote(7, &a.key("y")).await.unwrap();
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    assert_eq!(replayed(&store), in_room(&room).await);
}

#[tokio::test]
async fn one_room_per_document() {
    let (store, rooms, room) = setup();
    let id = room.id;
    room.apply_remote(7, &Typist::new(1).key("hello"))
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&room, &rooms.get(id)));
    assert!(!rooms.evict_now(id), "a room in use is never evicted");
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    drop(room);
    assert!(rooms.evict_now(id));
    let again = rooms.get(id);
    assert_eq!(
        in_room(&again).await,
        replayed(&store),
        "the next room loads what was stored"
    );
}

#[tokio::test]
async fn an_update_missing_its_dependency_is_reported() {
    let (store, _rooms, room) = setup();
    let a = Typist::new(1);
    let (first, second) = (a.key("1"), a.key("2"));
    let applied = room.apply_remote(7, &second).await.unwrap();
    assert!(applied.missing && applied.added, "{applied:?}");
    let resync = yrs::merge_updates_v1([first.as_slice(), second.as_slice()]).unwrap();
    let applied = room.apply_remote(7, &resync).await.unwrap();
    assert!(!applied.missing, "{applied:?}");
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    assert_eq!(
        replayed(&store).0,
        "12",
        "an update ahead of its dependency waits for the sender's re-sync"
    );
}

/// The stored state vectors carried by the durable acknowledgements a receiver got.
fn durable_svs(rx: &mut broadcast::Receiver<Frame>) -> Vec<StateVector> {
    use yrs::encoding::read::Cursor;
    use yrs::sync::{Message, MessageReader};
    use yrs::updates::decoder::DecoderV1;
    let mut out = Vec::new();
    loop {
        let f = match rx.try_recv() {
            Ok(f) => f,
            Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => break,
        };
        let Frame::Durable(bytes) = f else { continue };
        let mut decoder = DecoderV1::new(Cursor::new(&bytes));
        for m in MessageReader::new(&mut decoder) {
            if let Ok(Message::Custom(100, sv)) = m {
                out.push(StateVector::decode_v1(&sv).unwrap());
            }
        }
    }
    out
}

#[tokio::test]
async fn every_flush_acknowledges_the_stored_vector_room_wide() {
    let (_store, _rooms, room) = setup();
    let (mut sender, mut other) = (room.join(), room.join());
    let a = Typist::new(1);
    room.apply_remote(7, &a.key("a")).await.unwrap();
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    let want = a.0.transact().state_vector();
    assert_eq!(
        durable_svs(&mut sender).last(),
        Some(&want),
        "the sender hears what is stored"
    );
    assert_eq!(
        durable_svs(&mut other).last(),
        Some(&want),
        "and so does every other socket of the room"
    );
}

#[tokio::test]
async fn a_sender_that_dropped_before_the_store_hears_the_next_flush() {
    let (store, _rooms, room) = setup();
    let a = Typist::new(1);
    let update = a.key("typed");
    let held = store.hold.write().await;
    let gone = room.join();
    room.apply_remote(7, &update).await.unwrap();
    drop(gone);
    let mut back = room.join();
    let again = room.apply_remote(8, &update).await.unwrap();
    assert!(!again.missing, "the resend is a no-op for the server");
    drop(held);
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    let acked = durable_svs(&mut back);
    let want = a.0.transact().state_vector();
    assert_eq!(
        acked.last(),
        Some(&want),
        "the reconnected sender's update is covered by the room-wide ack"
    );
}

#[tokio::test]
async fn idle_sockets_get_at_most_one_ack_per_flush() {
    let (store, _rooms, room) = setup();
    let mut idle: Vec<_> = (0..200).map(|_| room.join()).collect();
    let a = Typist::new(1);
    for i in 0..300 {
        room.apply_remote(7, &a.key(&format!("{}", i % 10)))
            .await
            .unwrap();
        if i % 30 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    room.wait_flushed(Duration::from_secs(10)).await.unwrap();
    let rounds = store.mem.lock().unwrap().rounds;
    for rx in &mut idle {
        let n = durable_svs(rx).len();
        assert!(n >= 1 && n <= rounds, "acks {n} vs store rounds {rounds}");
    }
}

#[tokio::test]
async fn a_panicked_transaction_reloads_what_was_stored() {
    let (store, _rooms, room) = setup();
    let mut rx = room.join();
    room.apply_remote(7, &Typist::new(1).key("stored"))
        .await
        .unwrap();
    let r = room
        .transact(SERVER_ORIGIN, |txn| {
            let t = txn.get_or_insert_text("t");
            t.insert(txn, 0, "half ");
            panic!("injected");
        })
        .await;
    assert!(r.is_err());
    assert_eq!(kicked(&mut rx), Some(1011), "every peer resyncs");
    let mut text = None;
    for _ in 0..100 {
        if room.read().await.is_ok() {
            text = Some(in_room(&room).await.0);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        text.as_deref(),
        Some("stored"),
        "the half-applied write is gone, the stored one kept"
    );
    assert_eq!(replayed(&store), in_room(&room).await);
}

#[test]
fn an_ack_never_announces_less_than_before() {
    use crate::room::advanced;
    use yrs::block::ClientID;
    let sv = |pairs: &[(u64, u32)]| {
        pairs
            .iter()
            .map(|(c, k)| (ClientID::new(*c), *k))
            .collect::<StateVector>()
    };
    let old = sv(&[(1, 5), (2, 3)]);
    assert!(advanced(&sv(&[(1, 6), (2, 3)]), &old));
    assert!(
        advanced(&sv(&[(1, 5), (2, 3), (3, 1)]), &old),
        "a new client advances"
    );
    assert!(!advanced(&old, &old), "equal is not advanced");
    assert!(
        !advanced(&sv(&[(1, 9)]), &old),
        "losing a client's clock is never announced"
    );
    assert!(
        !advanced(&sv(&[(1, 4), (2, 9)]), &old),
        "a smaller clock is never announced"
    );
}
