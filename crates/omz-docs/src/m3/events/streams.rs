//! The live streams of one server and the dispatcher that feeds them.
//! Each event costs one visibility query over every stream's reader.
//! Its frame then goes into the queue of each stream that may hear it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{Notify, mpsc};
use uuid::Uuid;

use super::filter::{self, Reader, Target};
use crate::events::{DocsEvent, events};
use crate::hub::{Stopping, hub};

/// Live streams one person may hold.
pub const MAX_STREAMS_PER_PERSON: usize = 5;
/// Live streams one server holds.
pub const MAX_STREAMS: usize = 10_000;
/// Frames queued per stream; a stream further behind is told to `resync`.
pub const QUEUE: usize = 256;

/// One live stream as the dispatcher sees it.
#[derive(Debug)]
pub struct Sub {
    reader: Reader,
    tx: mpsc::Sender<Arc<str>>,
    lagged: AtomicBool,
    woken: Notify,
}

impl Sub {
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
    let sub = Arc::new(Sub {
        reader: Reader {
            person,
            keys: keys.into(),
        },
        tx,
        lagged: AtomicBool::new(false),
        woken: Notify::new(),
    });
    let id = streams.next.fetch_add(1, Ordering::Relaxed);
    {
        let mut subs = streams.subs();
        if subs.len() >= MAX_STREAMS {
            return Err(too_many(
                "the server holds as many event streams as it can".to_owned(),
            ));
        }
        let own = subs
            .values()
            .filter(|sub| sub.reader.person == person)
            .count();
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
pub async fn send(state: &AppState, streams: &Streams, event: DocsEvent) -> Result<()> {
    let subs: Vec<Arc<Sub>> = streams.subs().values().cloned().collect();
    if subs.is_empty() {
        return Ok(());
    }
    let (target, wire) = filter::wire(event);
    let readers: Vec<Reader> = subs.iter().map(|sub| sub.reader.clone()).collect();
    let (seen, wire) = match &target {
        Target::Names { page, space } => {
            let mut conn = state.db()?.pool().acquire().await?;
            (
                filter::levels(&mut conn, &readers, *page, *space).await?.0,
                wire,
            )
        }
        Target::PageNow(page) => {
            let mut conn = state.db()?.pool().acquire().await?;
            let (seen, at) = filter::levels(&mut conn, &readers, Some(*page), None).await?;
            (seen, wire.at(at))
        }
        Target::Person(_) | Target::Gone(_) => (HashMap::new(), wire),
    };
    let data: Arc<str> = Arc::from(serde_json::to_string(&wire)?);
    for (i, sub) in subs.iter().enumerate() {
        let view = seen.get(&i).copied().unwrap_or_default();
        if filter::hears(&target, &sub.reader, view) && sub.tx.try_send(Arc::clone(&data)).is_err()
        {
            sub.lag();
        }
    }
    Ok(())
}
