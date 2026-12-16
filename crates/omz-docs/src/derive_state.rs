//! What derives share in one process: the derive permits, the spawned derive tasks and the failing pages.
//! The shutdown drain waits for the tasks; the sweeper retries the failing pages.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::{Notify, Semaphore, SemaphorePermit};
use uuid::Uuid;

use omz_core::Error;
use tokio::time;

/// Derive transactions open at once (each holds a main-pool connection from `begin` to its commit).
pub const DERIVE_PERMITS: usize = 4;
/// A page whose derive failed this many times in a row is logged at error level, once per streak.
pub const FAILING_ALERT: u32 = 10;
/// The error class of a sweep derive that stepped aside for an interactive one (not a failure).
pub const YIELDED: &str = "docs_derive_yielded";

/// Who asks for a permit: the sweeper holds at most one while an interactive (REST, socket, settle) derive waits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    Interactive,
    Sweep,
}

/// The derive bookkeeping of one docs store.
#[derive(Debug)]
pub struct DeriveState {
    permits: Semaphore,
    open: InFlight,
    waiting: InFlight,
    swept: InFlight,
    longest_wait_ms: AtomicU64,
    tasks: Arc<Tasks>,
    failing: Mutex<HashMap<Uuid, Streak>>,
}

impl Default for DeriveState {
    fn default() -> Self {
        Self {
            permits: Semaphore::new(DERIVE_PERMITS),
            open: InFlight::default(),
            waiting: InFlight::default(),
            swept: InFlight::default(),
            longest_wait_ms: AtomicU64::new(0),
            tasks: Arc::default(),
            failing: Mutex::default(),
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One of [`DERIVE_PERMITS`], held from just before a derive's `begin` until it commits or rolls back.
#[derive(Debug)]
pub struct DerivePermit<'a> {
    _permit: SemaphorePermit<'a>,
    _open: Entered<'a>,
    _swept: Option<Entered<'a>>,
}

/// What asking for a permit gave.
#[derive(Debug)]
pub enum Got<'a> {
    Permit(DerivePermit<'a>),
    /// None freed within the wait
    Busy,
    /// A sweep derive steps aside: it holds one permit already and an interactive derive waits
    Yield,
}

impl DeriveState {
    /// Waits (first come, first served) at most `wait` for a derive permit.
    pub async fn permit(&self, lane: Lane, wait: Duration) -> Got<'_> {
        match lane {
            Lane::Interactive => self.interactive(wait).await,
            Lane::Sweep => self.swept(wait).await,
        }
    }

    async fn interactive(&self, wait: Duration) -> Got<'_> {
        let (queued, started) = (self.waiting.enter(), Instant::now());
        let got = time::timeout(wait, self.permits.acquire()).await;
        drop(queued);
        let waited = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.longest_wait_ms.fetch_max(waited, Ordering::AcqRel);
        let Ok(Ok(permit)) = got else {
            return Got::Busy;
        };
        Got::Permit(DerivePermit {
            _permit: permit,
            _open: self.open.enter(),
            _swept: None,
        })
    }

    // Checked before and after the wait: a sweep never takes a second permit while an interactive derive waits.
    async fn swept(&self, wait: Duration) -> Got<'_> {
        if self.sweep_steps_aside() {
            return Got::Yield;
        }
        let Ok(Ok(permit)) = time::timeout(wait, self.permits.acquire()).await else {
            return Got::Busy;
        };
        if self.sweep_steps_aside() {
            return Got::Yield;
        }
        let swept = Some(self.swept.enter());
        Got::Permit(DerivePermit {
            _permit: permit,
            _open: self.open.enter(),
            _swept: swept,
        })
    }

    fn sweep_steps_aside(&self) -> bool {
        self.swept.now() >= 1 && self.waiting() > 0
    }

    /// The longest an interactive derive waited for its permit so far.
    pub fn longest_wait(&self) -> Duration {
        Duration::from_millis(self.longest_wait_ms.load(Ordering::Acquire))
    }

    /// Interactive derives waiting for a permit now.
    pub fn waiting(&self) -> usize {
        self.waiting.now()
    }

    /// (permits free now, the most derive transactions open at once, the most sweep permits held at once).
    pub fn load(&self) -> (usize, usize, usize) {
        (
            self.permits.available_permits(),
            self.open.peak(),
            self.swept.peak(),
        )
    }

    /// Counts a spawned derive task until the guard drops.
    pub fn start(&self) -> Running {
        self.tasks.live.fetch_add(1, Ordering::AcqRel);
        Running(Arc::clone(&self.tasks))
    }

    /// Waits at most `within` until no derive task runs; false when some still did.
    pub async fn wait_idle(&self, within: Duration) -> bool {
        time::timeout(within, self.tasks.idle()).await.is_ok()
    }

    /// Records how a page's derive ended and what to log about it (a yield changes nothing).
    pub fn settled(&self, page: Uuid, failure: Option<&Error>) -> Note {
        let mut failing = lock(&self.failing);
        let Some(class) = failure.map(class_of) else {
            failing.remove(&page);
            return Note::Quiet;
        };
        if class == YIELDED {
            return Note::Quiet;
        }
        failing
            .entry(page)
            .or_insert(Streak { class, count: 0 })
            .next(class)
    }

    /// Pages whose last derive failed (`docs_derive_failing_pages` is their count).
    pub fn failing_pages(&self) -> Vec<Uuid> {
        lock(&self.failing).keys().copied().collect()
    }

    /// `docs_derive_failing_pages`: pages left stale by at least one failed derive in a row.
    pub fn failing_count(&self) -> usize {
        lock(&self.failing).len()
    }

    /// Forgets failing pages that were derived elsewhere or deleted since.
    pub fn keep_failing(&self, stale: &[Uuid]) {
        lock(&self.failing).retain(|page, _| stale.contains(page));
    }
}

/// What a settled derive should log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Note {
    Quiet,
    /// The first failure of its class in a row: one warning
    Warn,
    /// The [`FAILING_ALERT`]th failure in a row: one error
    Alert,
}

#[derive(Debug)]
struct Streak {
    class: &'static str,
    count: u32,
}

impl Streak {
    fn next(&mut self, class: &'static str) -> Note {
        let changed = self.count == 0 || self.class != class;
        (self.class, self.count) = (class, self.count.saturating_add(1));
        match (self.count == FAILING_ALERT, changed) {
            (true, _) => Note::Alert,
            (false, true) => Note::Warn,
            (false, false) => Note::Quiet,
        }
    }
}

/// The stable class of a derive failure (its log and gauge key).
#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
pub fn class_of(e: &Error) -> &'static str {
    match e {
        Error::Db(sqlx::Error::Database(d)) if d.code().as_deref() == Some("55P03") => {
            "lock_timeout"
        }
        Error::Db(sqlx::Error::PoolTimedOut) => "pool_timeout",
        Error::Db(_) => "database",
        Error::Domain { code, .. }
        | Error::BadRequest { code, .. }
        | Error::Conflict { code, .. } => code,
        _ => "other",
    }
}

#[derive(Debug, Default)]
struct Tasks {
    live: AtomicUsize,
    idle: Notify,
}

impl Tasks {
    async fn idle(&self) {
        loop {
            let notified = self.idle.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.live.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

/// A running derive task (see [`DeriveState::start`]).
#[derive(Debug)]
pub struct Running(Arc<Tasks>);

impl Drop for Running {
    fn drop(&mut self) {
        if self.0.live.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.idle.notify_waiters();
        }
    }
}

/// A gauge of work in flight and its high-water mark.
#[derive(Debug, Default)]
pub struct InFlight {
    now: AtomicUsize,
    peak: AtomicUsize,
}

impl InFlight {
    /// Counts one in until the guard drops.
    pub fn enter(&self) -> Entered<'_> {
        let now = self.now.fetch_add(1, Ordering::AcqRel) + 1;
        self.peak.fetch_max(now, Ordering::AcqRel);
        Entered(self)
    }

    pub fn now(&self) -> usize {
        self.now.load(Ordering::Acquire)
    }

    /// The most in flight at once so far.
    pub fn peak(&self) -> usize {
        self.peak.load(Ordering::Acquire)
    }
}

/// One unit counted by an [`InFlight`] gauge.
#[derive(Debug)]
pub struct Entered<'a>(&'a InFlight);

impl Drop for Entered<'_> {
    fn drop(&mut self) {
        self.0.now.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::time;

    use omz_core::Error;
    use uuid::Uuid;

    use super::{DERIVE_PERMITS, DeriveState, FAILING_ALERT, Got, Lane, Note, YIELDED};

    fn failed(code: &'static str) -> Error {
        Error::Conflict {
            code,
            message: String::new(),
        }
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "one assertion per step of a single streak"
    )]
    fn failure_streaks_warn_once_and_alert_at_the_threshold() {
        let ds = DeriveState::default();
        let (page, other) = (Uuid::now_v7(), Uuid::now_v7());
        assert_eq!(ds.settled(page, Some(&failed("a"))), Note::Warn);
        assert_eq!(ds.settled(page, Some(&failed("a"))), Note::Quiet);
        assert_eq!(ds.settled(page, Some(&failed("b"))), Note::Warn);
        assert_eq!(ds.settled(page, Some(&failed(YIELDED))), Note::Quiet);
        for _ in 3..FAILING_ALERT - 1 {
            assert_eq!(ds.settled(page, Some(&failed("b"))), Note::Quiet);
        }
        assert_eq!(ds.settled(page, Some(&failed("b"))), Note::Alert);
        assert_eq!(ds.settled(page, Some(&failed("b"))), Note::Quiet);
        assert_eq!(ds.settled(other, Some(&failed("a"))), Note::Warn);
        assert_eq!(ds.failing_count(), 2);
        ds.keep_failing(&[other]);
        assert_eq!(ds.failing_pages(), vec![other]);
        assert_eq!(ds.settled(other, None), Note::Quiet);
        assert_eq!(ds.failing_count(), 0);
        assert_eq!(ds.settled(page, Some(&failed(YIELDED))), Note::Quiet);
        assert_eq!(ds.failing_count(), 0, "a yield is not a failure");
    }

    #[tokio::test]
    async fn load_and_idle_follow_permits_and_tasks() {
        let ds = DeriveState::default();
        assert_eq!(ds.load(), (DERIVE_PERMITS, 0, 0));
        let sweep = ds.permit(Lane::Sweep, SHORT).await;
        let one = ds.permit(Lane::Interactive, SHORT).await;
        assert_eq!(ds.load(), (DERIVE_PERMITS - 2, 2, 1));
        drop((sweep, one));
        assert_eq!(ds.load(), (DERIVE_PERMITS, 2, 1));
        assert!(ds.wait_idle(SHORT).await);
        let running = ds.start();
        assert!(!ds.wait_idle(SHORT).await);
        drop(running);
        assert!(ds.wait_idle(SHORT).await);
    }

    const SHORT: Duration = Duration::from_millis(20);

    #[tokio::test]
    async fn a_sweep_holding_a_permit_steps_aside_for_a_waiting_interactive_derive() {
        let ds = DeriveState::default();
        let mut held = Vec::new();
        for _ in 0..DERIVE_PERMITS {
            let got = ds.permit(Lane::Interactive, SHORT).await;
            assert!(matches!(got, Got::Permit(_)));
            held.push(got);
        }
        let waiter = ds.permit(Lane::Interactive, Duration::from_secs(5));
        tokio::pin!(waiter);
        assert!(time::timeout(SHORT, &mut waiter).await.is_err());
        assert_eq!(ds.waiting(), 1);
        assert!(
            matches!(ds.permit(Lane::Sweep, SHORT).await, Got::Busy),
            "no sweep holds a permit yet: it waits like anyone"
        );
        held.pop();
        let got = waiter.await;
        assert!(matches!(got, Got::Permit(_)));
        assert!(ds.longest_wait() >= SHORT);
        held.push(got);
        held.pop();
        let sweep = ds.permit(Lane::Sweep, SHORT).await;
        assert!(matches!(sweep, Got::Permit(_)));
        let second = ds.permit(Lane::Interactive, Duration::from_secs(5));
        tokio::pin!(second);
        assert!(time::timeout(SHORT, &mut second).await.is_err());
        assert!(matches!(ds.permit(Lane::Sweep, SHORT).await, Got::Yield));
        drop(sweep);
        assert!(matches!(second.await, Got::Permit(_)));
    }

    #[tokio::test]
    async fn sweeps_share_permits_while_nobody_waits() {
        let ds = DeriveState::default();
        let first = ds.permit(Lane::Sweep, SHORT).await;
        assert!(matches!(first, Got::Permit(_)));
        assert!(matches!(
            ds.permit(Lane::Sweep, SHORT).await,
            Got::Permit(_)
        ));
        assert_eq!(ds.longest_wait(), Duration::ZERO);
        drop(first);
    }
}
