//! The update job: one JSON file in the server's data directory, written by the daemon that downloads the release
//! and by the update unit that switches, restarts and checks, read by both and by the daemon that comes up after.

use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::UpdateError;

/// The job file under the server's data directory.
pub const JOB_FILE: &str = "update/job.json";
/// How long the new daemon gets to answer as the new version, by default.
pub const HEALTH_SECS: u64 = 120;

/// Where an update stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Asking for the latest release.
    Checking,
    /// Fetching the archive.
    Downloading,
    /// Comparing it with `SHA256SUMS`.
    Verifying,
    /// Unpacking it next to the running release and trying the new `omzero`.
    Unpacking,
    /// Switching to the new release and restarting the daemon.
    Restarting,
    /// Waiting for the new daemon to answer as the new version.
    HealthCheck,
    /// The new daemon did not come up: back to the release before.
    RollingBack,
    /// Finished; see [`Outcome`].
    Finished,
}

/// How an update ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The new release runs.
    Done,
    /// The new release did not come up; the one before runs again. `reason` says why.
    RolledBack,
    /// It stopped before the switch (download, checksum, unpacking), or the rollback did not come up either.
    Failed,
}

/// One release of the switch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Side {
    pub version: String,
    /// Its directory under `versions/`.
    #[schema(value_type = String)]
    pub dir: PathBuf,
}

/// Who asked for the update, as the audit log records it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Requester {
    /// `user`, `api_key`, `local_root`, or `system` for an automatic install.
    pub kind: String,
    pub person: Option<String>,
}

/// The update job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Job {
    pub id: String,
    pub from: Side,
    pub to: Side,
    /// What `previous` pointed at before the switch, put back on a rollback.
    pub previous: Option<PathBuf>,
    /// The layout's root.
    pub root: PathBuf,
    /// The daemon's systemd unit.
    pub unit: String,
    /// The daemon's loopback URL, `https://127.0.0.1:<port>`.
    pub base: String,
    /// Its pinned certificate's SHA-256.
    pub fingerprint: String,
    pub requester: Requester,
    pub started_at: DateTime<Utc>,
    pub phase: Phase,
    /// What the phase is doing, or why it ended as it did.
    pub detail: String,
    pub outcome: Option<Outcome>,
    pub finished_at: Option<DateTime<Utc>>,
    /// How long the new daemon gets to answer.
    pub health_secs: u64,
    /// Whether a daemon wrote the outcome to the audit log.
    #[serde(default)]
    pub recorded: bool,
}

impl Job {
    /// The job file of the server with `data_dir`.
    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join(JOB_FILE)
    }

    /// The job at `path`; `None` when there is none.
    pub fn load(path: &Path) -> Result<Option<Self>, UpdateError> {
        match fs::read(path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes)
                    .map(Some)
                    .map_err(|source| UpdateError::Json {
                        what: path.display().to_string(),
                        source,
                    })
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(source) => Err(UpdateError::Io {
                path: path.to_owned(),
                source,
            }),
        }
    }

    /// Writes the job to `path` in one step, readable by root only.
    pub fn save(&self, path: &Path) -> Result<(), UpdateError> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(UpdateError::io(dir))?;
        }
        let bytes = serde_json::to_vec_pretty(self).map_err(|source| UpdateError::Json {
            what: path.display().to_string(),
            source,
        })?;
        let partial = path.with_extension(format!("json.{}", process::id()));
        fs::write(&partial, bytes).map_err(UpdateError::io(&partial))?;
        fs::set_permissions(&partial, fs::Permissions::from_mode(0o600))
            .map_err(UpdateError::io(&partial))?;
        fs::rename(&partial, path).map_err(UpdateError::io(path))
    }

    /// Moves to `phase` saying `detail`.
    pub fn enter(&mut self, phase: Phase, detail: impl Into<String>) {
        self.phase = phase;
        self.detail = detail.into();
    }

    /// Ends the job with `outcome`, saying why.
    pub fn end(&mut self, outcome: Outcome, detail: impl Into<String>) {
        self.phase = Phase::Finished;
        self.outcome = Some(outcome);
        self.detail = detail.into();
        self.finished_at = Some(Utc::now());
    }

    /// Whether the switch is under way: the daemon may be down.
    pub fn in_flight(&self) -> bool {
        self.outcome.is_none()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use chrono::Utc;

    use super::{Job, Outcome, Phase, Requester, Side};

    pub(crate) fn job(root: &Path) -> Job {
        Job {
            id: "job-1".to_owned(),
            from: Side {
                version: "0.2.4".to_owned(),
                dir: root.join("versions/0.2.4+aaaaaaaa"),
            },
            to: Side {
                version: "0.2.5".to_owned(),
                dir: root.join("versions/0.2.5+bbbbbbbb"),
            },
            previous: None,
            root: root.to_owned(),
            unit: "omegastar-zero.service".to_owned(),
            base: "https://127.0.0.1:7443".to_owned(),
            fingerprint: "ab".repeat(32),
            requester: Requester {
                kind: "user".to_owned(),
                person: Some("0193e8b0-0000-7000-8000-000000000001".to_owned()),
            },
            started_at: Utc::now(),
            phase: Phase::Restarting,
            detail: String::new(),
            outcome: None,
            finished_at: None,
            health_secs: 120,
            recorded: false,
        }
    }

    #[test]
    fn the_job_survives_a_round_trip_and_only_root_reads_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = Job::path(dir.path());
        assert_eq!(Job::load(&path).unwrap(), None);
        let mut saved = job(dir.path());
        saved.save(&path).unwrap();
        assert_eq!(Job::load(&path).unwrap(), Some(saved.clone()));
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert!(saved.in_flight());
        saved.enter(Phase::HealthCheck, "waiting");
        assert_eq!(
            (saved.phase, saved.detail.as_str()),
            (Phase::HealthCheck, "waiting")
        );
        saved.end(Outcome::RolledBack, "no answer");
        assert!(!saved.in_flight());
        assert_eq!(saved.phase, Phase::Finished);
        assert!(saved.finished_at.is_some());
        saved.save(&path).unwrap();
        assert_eq!(
            Job::load(&path).unwrap().unwrap().outcome,
            Some(Outcome::RolledBack)
        );
        fs::write(&path, "{").unwrap();
        assert!(Job::load(&path).is_err());
        let leftovers = fs::read_dir(path.parent().unwrap()).unwrap().count();
        assert_eq!(leftovers, 1);
    }
}
