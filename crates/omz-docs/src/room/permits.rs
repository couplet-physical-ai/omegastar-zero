//! Bounded permits for database work rooms start on their own, such as loads and re-checks.
//! When none frees in time, the answer is `503 db_busy`.

use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::Error;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time;

/// Room loads reading stored rows at once, over every room of the process.
pub const ROOM_LOAD_PERMITS: u32 = 4;
/// The bound one room open answers within, from its own start (permit, pool, read), else `503 db_busy`.
pub const ROOM_LOAD_WAIT: Duration = Duration::from_secs(10);

/// A named set of permits.
#[derive(Clone, Debug)]
pub struct Permits {
    name: &'static str,
    capacity: usize,
    sem: Arc<Semaphore>,
}

impl Permits {
    pub fn new(name: &'static str, n: usize) -> Self {
        let capacity = n.max(1);
        Self {
            name,
            capacity,
            sem: Arc::new(Semaphore::new(capacity)),
        }
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// Permits free now.
    pub fn available(&self) -> usize {
        self.sem.available_permits()
    }

    /// Waits at most `wait` for a permit.
    pub async fn acquire(&self, wait: Duration) -> Option<OwnedSemaphorePermit> {
        let got = time::timeout(wait, Arc::clone(&self.sem).acquire_owned()).await;
        got.ok()?.ok()
    }

    /// A permit only when one is free now.
    pub fn try_acquire(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.sem).try_acquire_owned().ok()
    }
}

/// `503 db_busy`: `what` waited too long for a permit or the database.
pub fn db_busy(what: &str) -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "db_busy",
        message: format!("the database is busy: {what} waited too long for its turn"),
        hint: "Retry after Retry-After seconds; nothing was changed.",
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{Permits, db_busy};

    #[tokio::test]
    async fn permits_bound_holders_and_free_on_drop() {
        let p = Permits::new("t", 1);
        assert_eq!((p.name(), p.capacity(), p.available()), ("t", 1, 1));
        let held = p.acquire(Duration::from_millis(10)).await;
        assert!(held.is_some());
        assert!(p.try_acquire().is_none());
        assert!(p.acquire(Duration::from_millis(20)).await.is_none());
        drop(held);
        assert!(p.try_acquire().is_some());
        assert_eq!(Permits::new("z", 0).capacity(), 1);
        let three = Permits::new("three", 3);
        assert_eq!((three.capacity(), three.available()), (3, 3));
    }

    #[test]
    fn db_busy_is_a_503() {
        let e = db_busy("x");
        assert!(e.to_string().contains("x waited"));
        assert!(matches!(
            e,
            omz_core::Error::Domain {
                code: "db_busy",
                ..
            }
        ));
    }
}
