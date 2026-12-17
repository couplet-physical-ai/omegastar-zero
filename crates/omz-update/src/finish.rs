//! The update unit's work: switch `current` to the downloaded release, restart the daemon, wait for it to answer as
//! the new version and, when it does not, switch back, restart again and record why.

use std::future::Future;
use std::path::Path;
use std::time::Duration;

use tokio::time::{Instant, sleep};
use tracing::{info, warn};

use crate::UpdateError;
use crate::job::{Job, Outcome, Phase};
use crate::layout::Layout;
use crate::systemd::Units;

/// What the daemon's health check said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Health {
    /// It answered, as this version.
    Answered { version: String },
    /// It did not answer; `why` says what happened instead.
    Silent { why: String },
}

/// Asks the daemon how it is, so tests can stand in for it.
pub trait Probe {
    fn health(&self) -> impl Future<Output = Health> + Send;
}

/// Ends the job as done and removes the releases older than the previous one.
fn done(mut job: Job, layout: &Layout, path: &Path) -> Result<Job, UpdateError> {
    job.end(
        Outcome::Done,
        format!("{} runs {}", job.unit, job.to.version),
    );
    job.save(path)?;
    info!(version = %job.to.version, "the update is done");
    prune(layout);
    Ok(job)
}

/// Removes old releases; a failure only costs disk space.
fn prune(layout: &Layout) {
    if let Err(error) = layout.prune() {
        warn!(error = %error.chain(), "cannot remove old releases");
    }
}

/// Answers in a row the new daemon must give, `poll` apart, to count as up.
const STEADY: u32 = 2;

/// Does the update unit's work with `units` and `probe`, looking every `poll`.
#[derive(Debug)]
pub struct Finisher<U, P> {
    pub units: U,
    pub probe: P,
    pub poll: Duration,
}

impl<U: Units + Sync, P: Probe + Sync> Finisher<U, P> {
    /// Finishes the job at `path` and answers it as it ended. A job that already ended is left alone.
    pub async fn run(&self, path: &Path) -> Result<Job, UpdateError> {
        let mut job = Job::load(path)?.ok_or_else(|| UpdateError::NoJob {
            path: path.to_owned(),
        })?;
        if !job.in_flight() {
            return Ok(job);
        }
        let layout = Layout::new(&job.root);
        let failure = self.switch_and_wait(&mut job, &layout, path).await?;
        match failure {
            None => done(job, &layout, path),
            Some(why) => self.roll_back(job, &layout, path, why).await,
        }
    }

    /// Switches to the new release, restarts and waits for it; answers why it did not come up.
    async fn switch_and_wait(
        &self,
        job: &mut Job,
        layout: &Layout,
        path: &Path,
    ) -> Result<Option<String>, UpdateError> {
        job.enter(
            Phase::Restarting,
            format!(
                "switching to {} and restarting {}",
                job.to.version, job.unit
            ),
        );
        job.save(path)?;
        let restarted = layout
            .switch(&job.to.dir)
            .and_then(|()| self.units.restart(&job.unit));
        if let Err(error) = restarted {
            return Ok(Some(format!(
                "{} did not restart: {}",
                job.unit,
                error.chain()
            )));
        }
        job.enter(
            Phase::HealthCheck,
            format!(
                "waiting up to {} s for {} to answer as {}",
                job.health_secs, job.unit, job.to.version
            ),
        );
        job.save(path)?;
        Ok(self.wait(&job.to.version, job.health_secs).await.err())
    }

    async fn roll_back(
        &self,
        mut job: Job,
        layout: &Layout,
        path: &Path,
        why: String,
    ) -> Result<Job, UpdateError> {
        let why = format!("{why}; the service was {}", self.units.describe(&job.unit));
        warn!(%why, "the new release did not come up; rolling back");
        job.enter(
            Phase::RollingBack,
            format!("{why}; going back to {}", job.from.version),
        );
        job.save(path)?;
        let back = self.back(&job, layout).await;
        match back {
            Ok(()) => job.end(Outcome::RolledBack, why),
            Err(again) => job.end(
                Outcome::Failed,
                format!(
                    "{why}; going back to {} failed too: {again}",
                    job.from.version
                ),
            ),
        }
        job.save(path)?;
        Ok(job)
    }

    /// Points `current` at the release before, restores `previous`, restarts and waits for the old version.
    async fn back(&self, job: &Job, layout: &Layout) -> Result<(), String> {
        let relinked = layout
            .point_current(&job.from.dir)
            .and_then(|()| match &job.previous {
                Some(previous) => layout.point_previous(previous),
                None => Ok(()),
            });
        relinked
            .and_then(|()| self.units.restart(&job.unit))
            .map_err(|error| error.chain())?;
        self.wait(&job.from.version, job.health_secs).await
    }

    /// Waits until the daemon answers as `version` [`STEADY`] times in a row, at most `secs` seconds.
    async fn wait(&self, version: &str, secs: u64) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(secs);
        let mut last = "no answer".to_owned();
        let mut steady = 0;
        loop {
            match self.probe.health().await {
                Health::Answered { version: seen } if seen == version => steady += 1,
                Health::Answered { version: seen } => {
                    steady = 0;
                    last = format!("it answered as {seen}");
                }
                Health::Silent { why } => {
                    steady = 0;
                    last = why;
                }
            }
            if steady >= STEADY {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "it did not answer as {version} within {secs} s (last: {last})"
                ));
            }
            sleep(self.poll).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::future::{Future, ready};
    use std::path::Path;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;

    use super::{Finisher, Health, Probe};
    use crate::UpdateError;
    use crate::job::tests::job;
    use crate::job::{Job, Outcome, Phase};
    use crate::layout::Layout;
    use crate::systemd::Units;

    /// systemd for the tests: counts restarts, fails the ones asked to fail.
    #[derive(Debug, Default)]
    struct FakeUnits {
        restarts: AtomicU32,
        fail_restart: bool,
    }

    impl FakeUnits {
        fn failing() -> Self {
            Self {
                fail_restart: true,
                ..Self::default()
            }
        }

        fn restarts(&self) -> u32 {
            self.restarts.load(Ordering::SeqCst)
        }
    }

    impl Units for FakeUnits {
        fn restart(&self, _unit: &str) -> Result<(), UpdateError> {
            self.restarts.fetch_add(1, Ordering::SeqCst);
            if self.fail_restart {
                return Err(UpdateError::Command {
                    command: "systemctl restart".to_owned(),
                    output: "Job failed".to_owned(),
                });
            }
            Ok(())
        }

        fn describe(&self, _unit: &str) -> String {
            "activating/auto-restart".to_owned()
        }
    }

    /// The daemon for the tests: answers as the release `current` points at, unless that release is broken.
    #[derive(Debug)]
    struct FakeDaemon {
        layout: Layout,
        broken: &'static str,
    }

    impl FakeDaemon {
        fn answer(&self) -> Health {
            let Some(dir) = self.layout.current_dir() else {
                return Health::Silent {
                    why: "connection refused".to_owned(),
                };
            };
            let version = fs::read_to_string(dir.join("omzero")).unwrap();
            if version == self.broken {
                Health::Silent {
                    why: "connection refused".to_owned(),
                }
            } else {
                Health::Answered { version }
            }
        }
    }

    impl Probe for FakeDaemon {
        fn health(&self) -> impl Future<Output = Health> + Send {
            ready(self.answer())
        }
    }

    fn laid_out(root: &Path) -> (Layout, Job) {
        let layout = Layout::new(root);
        let mut job = job(root);
        for side in [&job.from, &job.to] {
            fs::create_dir_all(&side.dir).unwrap();
            fs::write(side.dir.join("omzero"), &side.version).unwrap();
        }
        layout.switch(&job.from.dir).unwrap();
        job.health_secs = 1;
        (layout, job)
    }

    fn finisher(
        layout: &Layout,
        broken: &'static str,
        units: FakeUnits,
    ) -> Finisher<FakeUnits, FakeDaemon> {
        Finisher {
            units,
            probe: FakeDaemon {
                layout: layout.clone(),
                broken,
            },
            poll: Duration::from_millis(10),
        }
    }

    #[tokio::test]
    async fn a_healthy_release_stays_and_the_old_one_becomes_previous() {
        let dir = tempfile::tempdir().unwrap();
        let (layout, job) = laid_out(dir.path());
        let path = Job::path(dir.path());
        job.save(&path).unwrap();
        let finish = finisher(&layout, "", FakeUnits::default());
        let ended = finish.run(&path).await.unwrap();
        assert_eq!(ended.outcome, Some(Outcome::Done));
        assert_eq!(ended.phase, Phase::Finished);
        assert_eq!(ended.detail, "omegastar-zero.service runs 0.2.5");
        assert_eq!(layout.current_dir(), Some(job.to.dir.clone()));
        assert_eq!(layout.previous_dir(), Some(job.from.dir.clone()));
        assert_eq!(finish.units.restarts(), 1);
        assert_eq!(Job::load(&path).unwrap(), Some(ended.clone()));
        let again = finish.run(&path).await.unwrap();
        assert_eq!(again, ended, "a finished job is left alone");
        assert_eq!(finish.units.restarts(), 1);
    }

    #[tokio::test]
    async fn a_release_that_never_answers_is_rolled_back_with_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let (layout, job) = laid_out(dir.path());
        let path = Job::path(dir.path());
        job.save(&path).unwrap();
        let finish = finisher(&layout, "0.2.5", FakeUnits::default());
        let ended = finish.run(&path).await.unwrap();
        assert_eq!(ended.outcome, Some(Outcome::RolledBack));
        assert!(
            ended.detail.starts_with(
                "it did not answer as 0.2.5 within 1 s (last: connection refused); the service was activating/auto-restart"
            ),
            "{}",
            ended.detail
        );
        assert_eq!(layout.current_dir(), Some(job.from.dir.clone()));
        assert_eq!(finish.units.restarts(), 2);
        assert!(job.to.dir.exists(), "the bad release stays for a look");
    }

    #[tokio::test]
    async fn a_failed_restart_rolls_back_and_a_failed_rollback_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let (layout, mut job) = laid_out(dir.path());
        job.previous = Some(job.from.dir.clone());
        let path = Job::path(dir.path());
        job.save(&path).unwrap();
        let finish = finisher(&layout, "", FakeUnits::failing());
        let ended = finish.run(&path).await.unwrap();
        assert_eq!(ended.outcome, Some(Outcome::Failed));
        assert!(
            ended.detail.contains(
                "omegastar-zero.service did not restart: `systemctl restart` failed: Job failed"
            ),
            "{}",
            ended.detail
        );
        assert!(
            ended.detail.contains("going back to 0.2.4 failed too"),
            "{}",
            ended.detail
        );
        assert_eq!(layout.current_dir(), Some(job.from.dir.clone()));
    }

    #[tokio::test]
    async fn a_missing_job_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let finish = finisher(&Layout::new(dir.path()), "", FakeUnits::default());
        assert!(matches!(
            finish.run(&dir.path().join("none.json")).await,
            Err(UpdateError::NoJob { .. })
        ));
    }
}
