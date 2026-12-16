//! The docs hub holds the principal and directory caches that the routes and the background tasks of one server
//! share, and every clone of the state finds the same hub in its typed slot.
//! [`start`] runs before serving and [`Docs::stop`] after.

use std::future::Future;
use std::mem;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use omz_core::AppState;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time;

use crate::caller::PrincipalCache;
use crate::health;
use crate::live;
use crate::m3::attachments::orphan;
use crate::m3::search::embed;
use crate::principals::DirectoryCache;
use crate::upgrade;

/// How long [`Docs::stop`] waits for background tasks before abandoning them.
pub const STOP_WITHIN: Duration = Duration::from_secs(10);

/// One server's shared docs state.
#[derive(Debug)]
pub struct Hub {
    pub(crate) principals: PrincipalCache,
    pub(crate) directory: DirectoryCache,
    stopping: watch::Sender<bool>,
    tasks: Mutex<JoinSet<()>>,
}

impl Default for Hub {
    fn default() -> Self {
        Self {
            principals: PrincipalCache::default(),
            directory: DirectoryCache::default(),
            stopping: watch::Sender::new(false),
            tasks: Mutex::new(JoinSet::new()),
        }
    }
}

impl Hub {
    /// Runs `task` until the server stops. It gets a [`Stopping`] to watch; [`Docs::stop`] waits for it.
    pub fn spawn<F>(&self, task: impl FnOnce(Stopping) -> F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let stopping = Stopping(self.stopping.subscribe());
        self.tasks().spawn(task(stopping));
    }

    /// A [`Stopping`] for work that is not a spawned task, such as a stream.
    pub fn stopping(&self) -> Stopping {
        Stopping(self.stopping.subscribe())
    }

    fn tasks(&self) -> MutexGuard<'_, JoinSet<()>> {
        self.tasks.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Tells a background task that the server is stopping.
#[derive(Debug, Clone)]
pub struct Stopping(watch::Receiver<bool>);

impl Stopping {
    /// Resolves once the server stops.
    pub async fn wait(&mut self) {
        let stopped = self.0.wait_for(|stopping| *stopping).await;
        if stopped.is_err() {
            tracing::debug!("docs: hub dropped before stop");
        }
    }
}

/// The hub of `state`, made on first use.
pub fn hub(state: &AppState) -> Arc<Hub> {
    state.extension(Hub::default)
}

/// The running docs background work, returned by [`start`].
#[must_use = "call stop() after the server returns, so background work ends cleanly"]
#[derive(Debug)]
pub struct Docs {
    hub: Arc<Hub>,
}

/// Starts the docs background work of `state`; call before serving.
pub fn start(state: &AppState) -> Docs {
    upgrade::spawn(state);
    health::counters(state);
    live::start(state);
    orphan::run(state);
    embed::run(state);
    Docs { hub: hub(state) }
}

impl Docs {
    /// Tells every background task to stop and waits up to [`STOP_WITHIN`] for them.
    /// Tasks still running then are aborted.
    pub async fn stop(self) {
        self.stop_within(STOP_WITHIN).await;
    }

    async fn stop_within(self, bound: Duration) {
        self.hub.stopping.send_replace(true);
        let mut tasks = mem::take(&mut *self.hub.tasks());
        let drained = time::timeout(bound, async {
            while let Some(done) = tasks.join_next().await {
                if let Err(error) = done {
                    tracing::warn!(%error, "docs: a background task failed while stopping");
                }
            }
        })
        .await;
        if drained.is_err() {
            tracing::warn!(
                left = tasks.len(),
                "docs: background tasks did not stop in time; aborting them"
            );
            tasks.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use omz_core::auth::setup_authenticator;
    use omz_core::{AppState, Config};
    use tokio::time::{Instant, sleep};

    use super::{hub, start};

    fn state() -> AppState {
        AppState::new(Config::default(), Vec::new(), setup_authenticator).unwrap()
    }

    #[test]
    fn every_clone_of_the_state_shares_one_hub() {
        let state = state();
        assert!(Arc::ptr_eq(&hub(&state), &hub(&state.clone())));
        assert!(!Arc::ptr_eq(&hub(&state), &hub(&self::state())));
    }

    #[tokio::test]
    async fn stop_tells_tasks_and_waits_for_them() {
        let state = state();
        let docs = start(&state);
        let finished = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&finished);
        hub(&state).spawn(|mut stopping| async move {
            stopping.wait().await;
            sleep(Duration::from_millis(50)).await;
            seen.store(true, Ordering::SeqCst);
        });
        sleep(Duration::from_millis(200)).await;
        assert!(!finished.load(Ordering::SeqCst));
        docs.stop().await;
        assert!(finished.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_task_that_ignores_stop_is_aborted_at_the_bound() {
        let state = state();
        let docs = start(&state);
        let finished = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&finished);
        hub(&state).spawn(|_| async move {
            sleep(Duration::from_secs(3600)).await;
            seen.store(true, Ordering::SeqCst);
        });
        let began = Instant::now();
        docs.stop_within(Duration::from_millis(300)).await;
        let took = began.elapsed();
        assert!(
            took >= Duration::from_millis(300) && took < Duration::from_secs(5),
            "{took:?}"
        );
        assert!(!finished.load(Ordering::SeqCst));
        assert!(hub(&state).tasks().is_empty());
    }
}
