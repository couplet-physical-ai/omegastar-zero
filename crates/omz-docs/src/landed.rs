//! After a content write is in the room (applied, maybe stored): the derive refresh and the audit row. Neither may
//! turn a landed write into a retryable answer; an audit row is written only once its write is stored.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use omz_core::{AppState, Result};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::caller::Caller;
use crate::content;
use crate::db;
use crate::derive::{self, DERIVE_WAIT_REST};
use crate::health::{self, Counters};
use crate::room::store::DocRoom;
use crate::room::{Author, Settled, Written, db_busy};
use tokio::time;

/// Writes that landed without their audit row since the process started (each also logged at error).
pub static UNAUDITED_WRITES: AtomicU64 = AtomicU64::new(0);
/// Writes answered 202 whose derive and audit still wait for the store.
pub static PENDING_COMPLETIONS: AtomicU64 = AtomicU64::new(0);
/// A completion still waiting this long logs one warning, then keeps waiting.
pub const COMPLETION_WARN: Duration = Duration::from_secs(120);
/// A page with this many completions waiting refuses new server-side content writes (503 `db_busy`).
pub const MAX_PENDING_COMPLETIONS: usize = 32;

/// Completions waiting per page, over the process.
static WAITING: LazyLock<Mutex<HashMap<Uuid, usize>>> = LazyLock::new(Mutex::default);

fn waiting() -> MutexGuard<'static, HashMap<Uuid, usize>> {
    WAITING.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `503 db_busy` when `page` already has [`MAX_PENDING_COMPLETIONS`] writes waiting for their store.
pub fn admit(page: Uuid) -> Result<()> {
    if waiting().get(&page).copied().unwrap_or_default() >= MAX_PENDING_COMPLETIONS {
        return Err(db_busy("storing this page's earlier writes"));
    }
    Ok(())
}

/// The `content_rev` after a landed write.
/// `None` while it is not stored; a completion derives it once stored.
/// Also `None` when its derive missed [`DERIVE_WAIT_REST`]; the task, the next edit or the sweep derives it.
pub async fn derived(
    st: &AppState,
    room: &Arc<DocRoom>,
    author: Author,
    w: Written,
) -> Result<Option<i64>> {
    if !w.stored {
        if let Some(ticket) = w.ticket {
            spawn_completion(room, author, ticket);
        }
        return Ok(None);
    }
    let rev = match derive::refresh_within(room, author, DERIVE_WAIT_REST).await {
        Ok(Some(rev)) => Ok(rev),
        Ok(None) => content::stored_rev(st, room.id).await,
        Err(e) => Err(e),
    };
    Ok(rev
        .inspect_err(|e| {
            let seq = room.durable_seq();
            tracing::warn!(page = %room.id, seq, error = %e, "no derived rev after a stored write; it is derived later");
        })
        .ok())
}

struct Pending(Uuid, Option<Arc<Counters>>);

impl Pending {
    fn new(page: Uuid, counters: Option<Arc<Counters>>) -> Self {
        *waiting().entry(page).or_default() += 1;
        PENDING_COMPLETIONS.fetch_add(1, Ordering::Relaxed);
        if let Some(c) = &counters {
            c.pending_completions.fetch_add(1, Ordering::Relaxed);
        }
        Self(page, counters)
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        let mut w = waiting();
        if let Some(n) = w.get_mut(&self.0) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                w.remove(&self.0);
            }
        }
        PENDING_COMPLETIONS.fetch_sub(1, Ordering::Relaxed);
        if let Some(c) = &self.1 {
            c.pending_completions.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

// A 202 write: waits (no time limit, one warning past COMPLETION_WARN) until the room stores it, then derives.
#[expect(clippy::single_match_else, reason = "ported verbatim from Folio")]
fn spawn_completion(room: &Arc<DocRoom>, author: Author, ticket: u64) {
    let counters = room.store().state().map(|st| health::counters(&st));
    let pending = Pending::new(room.id, counters);
    let room = Arc::clone(room);
    drop(tokio::spawn(async move {
        let _pending = pending;
        let settled = room.settled(ticket);
        tokio::pin!(settled);
        let outcome = match time::timeout(COMPLETION_WARN, &mut settled).await {
            Ok(s) => s,
            Err(_) => {
                tracing::warn!(page = %room.id, ticket, "a write still waits for its store");
                settled.await
            }
        };
        match outcome {
            Settled::Stored => {
                if let Err(e) = derive::refresh(&room, author).await {
                    tracing::debug!(page = %room.id, error = %e, "completion derive failed; the sweep derives it");
                }
            }
            Settled::Abandoned => {
                tracing::warn!(page = %room.id, ticket, "write dropped before it was stored");
            }
        }
    }));
}

/// Writes the audit row of a stored write; a failure is counted and logged (the change is in the page).
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
pub async fn audit(st: &AppState, c: &Caller, page: Uuid, action: &str, counts: Value) {
    let data = match counts {
        Value::Object(m) => m,
        other => Map::from_iter([("counts".to_owned(), other)]),
    };
    let done = async {
        let mut tx = db::begin(st).await?;
        db::audit(&mut tx, c, action, &format!("page:{page}"), data).await?;
        tx.commit().await?;
        Ok::<_, omz_core::Error>(())
    };
    if let Err(e) = done.await {
        UNAUDITED_WRITES.fetch_add(1, Ordering::Relaxed);
        health::counters(st)
            .unaudited_writes
            .fetch_add(1, Ordering::Relaxed);
        tracing::error!(%page, action, error = %e, "docs write landed without its audit row");
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;

    use uuid::Uuid;

    use super::{MAX_PENDING_COMPLETIONS, Pending, admit, waiting};
    use crate::health::Counters;

    #[test]
    fn a_waiting_completion_shows_in_the_health_gauge_until_it_ends() {
        let counters = Arc::new(Counters::default());
        let gauge = || counters.pending_completions.load(Ordering::Relaxed);
        let first = Pending::new(Uuid::now_v7(), Some(Arc::clone(&counters)));
        let second = Pending::new(Uuid::now_v7(), Some(Arc::clone(&counters)));
        assert_eq!(gauge(), 2);
        drop(first);
        assert_eq!(gauge(), 1);
        drop(second);
        assert_eq!(gauge(), 0);
    }

    #[test]
    fn a_page_with_too_many_waiting_completions_refuses_new_writes() {
        let page = Uuid::now_v7();
        let other = Uuid::now_v7();
        let mut held: Vec<Pending> = (0..MAX_PENDING_COMPLETIONS - 1)
            .map(|_| Pending::new(page, None))
            .collect();
        assert!(admit(page).is_ok());
        held.push(Pending::new(page, None));
        assert!(admit(page).is_err());
        assert!(admit(other).is_ok());
        held.pop();
        assert!(admit(page).is_ok());
        held.push(Pending::new(page, None));
        assert!(admit(page).is_err(), "the count survives a release");
        held.clear();
        assert!(admit(page).is_ok());
        assert!(!waiting().contains_key(&page));
    }
}
