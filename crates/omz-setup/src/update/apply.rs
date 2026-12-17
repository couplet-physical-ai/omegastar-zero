//! Installing a release: download it and `SHA256SUMS`, check the archive, unpack it next to the running release, try
//! its `omzero`, write the job and start the update unit, which switches, restarts and checks.

use std::env;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use chrono::{DateTime, Utc};
use omz_core::{AppState, Config};
use omz_update::job::{HEALTH_SECS, Job, Outcome, Phase, Requester, Side};
use omz_update::layout::{BIN_LINK, Layout, Loose, TUI, TUI_LINK, WEB};
use omz_update::release::{Progress, download, fetch};
use omz_update::sums::{self, SUMS};
use omz_update::unpack::{BINARY, unpack};
use omz_update::{CURRENT, Release, UpdateError, systemd};
use serde::Serialize;
use serde_json::json;
use tokio::process::Command;
use tokio::time::timeout;
use tracing::{info, warn};
use utoipa::ToSchema;
use uuid::Uuid;

use super::store::{audit, notice, tell_admins};
use crate::machine::Setup;

/// How long the new daemon gets to answer as the new version, from `OMZ_UPDATE_HEALTH_SECS`, 10 s to 30 min.
pub(crate) const HEALTH_ENV: &str = "OMZ_UPDATE_HEALTH_SECS";

/// The update running or last run in this process, before the switch; the job file has the rest.
static RUN: Mutex<Option<RunView>> = Mutex::new(None);

/// An update as the API shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct RunView {
    pub(crate) id: String,
    pub(crate) phase: Phase,
    pub(crate) from: String,
    pub(crate) to: String,
    /// Whole percent of the download, while downloading and the size is known.
    pub(crate) progress: Option<u8>,
    /// What the phase does, or why the update ended as it did.
    pub(crate) detail: String,
    pub(crate) started_at: DateTime<Utc>,
    pub(crate) finished_at: Option<DateTime<Utc>>,
    /// Set once it ended.
    pub(crate) outcome: Option<Outcome>,
}

impl RunView {
    fn of_job(job: &Job) -> Self {
        Self {
            id: job.id.clone(),
            phase: job.phase,
            from: job.from.version.clone(),
            to: job.to.version.clone(),
            progress: None,
            detail: job.detail.clone(),
            started_at: job.started_at,
            finished_at: job.finished_at,
            outcome: job.outcome,
        }
    }
}

fn lock() -> MutexGuard<'static, Option<RunView>> {
    RUN.lock().unwrap_or_else(PoisonError::into_inner)
}

fn set(change: impl FnOnce(&mut RunView)) {
    if let Some(run) = lock().as_mut() {
        change(run);
    }
}

fn enter(phase: Phase, detail: impl Into<String>) {
    let detail = detail.into();
    set(|run| {
        run.phase = phase;
        run.detail = detail;
        run.progress = None;
    });
}

/// The update to show: the one in this process when it is newer than the job file's, else the job's.
pub(crate) fn current_run(config: &Config) -> Option<RunView> {
    let job = Job::load(&Job::path(&config.data_dir))
        .ok()
        .flatten()
        .map(|job| RunView::of_job(&job));
    let here = lock().clone();
    match (here, job) {
        (Some(here), Some(job)) if job.started_at >= here.started_at => Some(job),
        (Some(here), _) => Some(here),
        (None, job) => job,
    }
}

/// Whether an update runs: in this process, or the job file's switch is under way.
pub(crate) fn running(config: &Config) -> bool {
    current_run(config).is_some_and(|run| run.outcome.is_none())
}

/// Whether the job file's switch is under way.
fn switching(config: &Config) -> bool {
    Job::load(&Job::path(&config.data_dir))
        .ok()
        .flatten()
        .is_some_and(|job| job.in_flight())
}

/// Removes what a download left, saying so when it cannot.
fn clear(staging: &Path) {
    if let Err(error) = fs::remove_dir_all(staging)
        && error.kind() != ErrorKind::NotFound
    {
        warn!(%error, dir = %staging.display(), "cannot remove the download");
    }
}

/// How this server is installed, as far as updating it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Install {
    pub(crate) layout: Layout,
    /// The daemon's systemd unit.
    pub(crate) unit: String,
    /// Installed before releases had versioned directories: the first update lays the running one out first.
    pub(crate) legacy: bool,
}

/// What [`install`] looks at, so tests can describe a machine.
#[derive(Debug, Clone)]
pub(crate) struct Machine {
    pub(crate) root: bool,
    pub(crate) unit: Option<String>,
    pub(crate) exe: Option<PathBuf>,
}

impl Machine {
    #[cfg_attr(test, mutants::skip)]
    pub(crate) fn this() -> Self {
        Self {
            root: fs::metadata("/proc/self").is_ok_and(|meta| meta.uid() == 0),
            unit: systemd::own_unit(),
            exe: env::current_exe().ok(),
        }
    }
}

/// How this server can update itself, or why it cannot.
pub(crate) fn install(machine: &Machine) -> Result<Install, String> {
    let Some(unit) = machine.unit.clone() else {
        return Err(
            "the server does not run as a systemd service; update it with the installer".to_owned(),
        );
    };
    if !machine.root {
        return Err(
            "the server does not run as root, so it cannot replace its own files".to_owned(),
        );
    }
    let Some(exe) = &machine.exe else {
        return Err("the server cannot tell where its executable is".to_owned());
    };
    if let Some(layout) = Layout::of_exe(exe) {
        return Ok(Install {
            layout,
            unit,
            legacy: false,
        });
    }
    if exe == Path::new(BIN_LINK) {
        return Ok(Install {
            layout: Layout::standard(),
            unit,
            legacy: true,
        });
    }
    Err(format!(
        "the server runs from {}, not from a release the installer put in place",
        exe.display()
    ))
}

/// Seconds the new daemon gets to answer, from [`HEALTH_ENV`].
fn health_secs() -> u64 {
    env::var(HEALTH_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map_or(HEALTH_SECS, |secs| secs.clamp(10, 1800))
}

/// Starts the update to `release` in the background; false when one already runs.
#[cfg_attr(test, mutants::skip)]
pub(crate) fn start(setup: &Setup, install: Install, release: Release, who: Requester) -> bool {
    if switching(setup.app().config()) {
        return false;
    }
    {
        let mut run = lock();
        if run.as_ref().is_some_and(|run| run.outcome.is_none()) {
            return false;
        }
        *run = Some(RunView {
            id: Uuid::now_v7().to_string(),
            phase: Phase::Downloading,
            from: CURRENT.to_owned(),
            to: release.version.clone(),
            progress: None,
            detail: format!("downloading {}", release.version),
            started_at: Utc::now(),
            finished_at: None,
            outcome: None,
        });
    }
    let setup = setup.clone();
    tokio::spawn(async move {
        let version = release.version.clone();
        if let Err(error) = run(&setup, &install, &release, &who).await {
            let why = error.chain();
            warn!(%why, version, "the update failed before the switch");
            set(|run| {
                run.phase = Phase::Finished;
                run.outcome = Some(Outcome::Failed);
                run.detail.clone_from(&why);
                run.finished_at = Some(Utc::now());
            });
            let data = json!({"from": CURRENT, "to": version, "reason": why});
            audit(setup.app(), &who, "server.update.failed", &data).await;
            let title = format!("The update to {version} failed");
            tell_admins(setup.app(), notice(title, why, &version)).await;
        }
    });
    true
}

#[cfg_attr(test, mutants::skip)]
async fn run(
    setup: &Setup,
    install: &Install,
    release: &Release,
    who: &Requester,
) -> Result<(), UpdateError> {
    let app = setup.app();
    let layout = &install.layout;
    let id = lock()
        .as_ref()
        .map_or_else(|| Uuid::now_v7().to_string(), |run| run.id.clone());
    let staging = layout.staging().join(&id);
    let fetched = fetch_release(app, &staging, release).await;
    let unpacked = match fetched {
        Ok(unpacked) => unpacked,
        Err(error) => {
            clear(&staging);
            return Err(error);
        }
    };
    let from = current_dir(app.config(), install)?;
    let to = layout.adopt(&unpacked, &release.version)?;
    clear(&staging);
    let job = Job {
        id,
        from: Side {
            version: CURRENT.to_owned(),
            dir: from,
        },
        to: Side {
            version: release.version.clone(),
            dir: to,
        },
        previous: layout.previous_dir(),
        root: layout.root.clone(),
        unit: install.unit.clone(),
        base: format!("https://127.0.0.1:{}", app.config().listen.port()),
        fingerprint: setup.tls().fingerprint(),
        requester: who.clone(),
        started_at: Utc::now(),
        phase: Phase::Restarting,
        detail: format!(
            "switching to {} and restarting {}",
            release.version, install.unit
        ),
        outcome: None,
        finished_at: None,
        health_secs: health_secs(),
        recorded: false,
    };
    hand_over(app, install, &job).await
}

/// Writes the job, makes sure the update unit is there and starts it.
#[cfg_attr(test, mutants::skip)]
async fn hand_over(app: &AppState, install: &Install, job: &Job) -> Result<(), UpdateError> {
    let path = Job::path(&app.config().data_dir);
    job.save(&path)?;
    let bin = install.layout.current().join(BINARY);
    if systemd::write_update_unit(&install.unit, &bin, &path)? {
        systemd::reload()?;
    }
    let data = json!({"from": job.from.version, "to": job.to.version, "unit": job.unit});
    audit(app, &job.requester, "server.update.apply", &data).await;
    enter(Phase::Restarting, job.detail.clone());
    info!(from = %job.from.version, to = %job.to.version, "handing the update to {}", systemd::update_unit(&job.unit));
    systemd::start_update(&install.unit)
}

/// The running release's directory; an install from before versioned directories is laid out first.
#[cfg_attr(test, mutants::skip)]
fn current_dir(config: &Config, install: &Install) -> Result<PathBuf, UpdateError> {
    let layout = &install.layout;
    if !install.legacy
        && let Some(dir) = layout.current_dir()
    {
        return Ok(dir);
    }
    let exe = env::current_exe().map_err(UpdateError::io(BIN_LINK))?;
    let tui = Path::new(TUI_LINK);
    let loose = Loose {
        binary: &exe,
        tui: Some(tui),
        web: config.web_dir.as_deref(),
    };
    let dir = layout.copy_in(CURRENT, loose)?;
    layout.switch(&dir)?;
    layout.link(Path::new(BIN_LINK), BINARY)?;
    if tui.exists() {
        layout.link(tui, TUI)?;
    }
    if let Some(web) = &config.web_dir {
        layout.link(web, WEB)?;
    }
    info!(dir = %dir.display(), "laid the running release out for updates");
    Ok(dir)
}

/// Downloads, checks and unpacks `release` under `staging`; answers the unpacked directory.
#[cfg_attr(test, mutants::skip)]
async fn fetch_release(
    app: &AppState,
    staging: &Path,
    release: &Release,
) -> Result<PathBuf, UpdateError> {
    fs::create_dir_all(staging).map_err(UpdateError::io(staging))?;
    let name = sums::archive_name()?;
    let listed = fetch(app.http(), &release.asset_url(SUMS)?).await?;
    let expected = sums::expected(&String::from_utf8_lossy(&listed), &name)?;
    let archive = staging.join(&name);
    let got = download(
        app.http(),
        &release.asset_url(&name)?,
        &archive,
        |progress: Progress| {
            set(|run| run.progress = progress.percent());
        },
    )
    .await?;
    enter(
        Phase::Verifying,
        format!("checking {name} against SHA256SUMS"),
    );
    if got != expected {
        return Err(UpdateError::Checksum {
            name,
            expected,
            got,
        });
    }
    enter(
        Phase::Unpacking,
        format!("unpacking {} next to {CURRENT}", release.version),
    );
    let unpacked = staging.join("release");
    unpack(&archive, &unpacked)?;
    fs::remove_file(&archive).map_err(UpdateError::io(&archive))?;
    try_binary(&unpacked.join(BINARY), &release.version).await?;
    Ok(unpacked)
}

/// Runs `<binary> version` and checks that it says `omzero <version>`: a wrong build fails here, before the switch.
#[cfg_attr(test, mutants::skip)]
async fn try_binary(binary: &Path, version: &str) -> Result<(), UpdateError> {
    let command = format!("{} version", binary.display());
    let ran = timeout(
        Duration::from_secs(30),
        Command::new(binary).arg("version").output(),
    )
    .await;
    let out = match ran {
        Ok(Ok(out)) => out,
        Ok(Err(source)) => {
            return Err(UpdateError::Io {
                path: binary.to_owned(),
                source,
            });
        }
        Err(_elapsed) => {
            return Err(UpdateError::Command {
                command,
                output: "no answer within 30 s".to_owned(),
            });
        }
    };
    let said = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if out.status.success() && said == format!("omzero {version}") {
        Ok(())
    } else {
        Err(UpdateError::WrongBinary {
            said,
            expected: version.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use omz_update::layout::Layout;

    use super::{Install, Machine, install};

    fn machine(unit: Option<&str>, exe: Option<&str>) -> Machine {
        Machine {
            root: true,
            unit: unit.map(str::to_owned),
            exe: exe.map(PathBuf::from),
        }
    }

    #[test]
    fn only_a_root_service_run_from_an_installed_release_updates_itself() {
        let unit = Some("omegastar-zero.service");
        assert_eq!(
            install(&machine(
                unit,
                Some("/opt/omz/versions/0.2.4+aaaaaaaa/omzero")
            )),
            Ok(Install {
                layout: Layout::new("/opt/omz"),
                unit: "omegastar-zero.service".to_owned(),
                legacy: false,
            })
        );
        assert_eq!(
            install(&machine(unit, Some("/usr/local/bin/omzero"))),
            Ok(Install {
                layout: Layout::standard(),
                unit: "omegastar-zero.service".to_owned(),
                legacy: true,
            })
        );
        let why = |m: Machine| install(&m).unwrap_err();
        assert!(why(machine(None, Some("/usr/local/bin/omzero"))).contains("systemd service"));
        let user = Machine {
            root: false,
            ..machine(unit, Some("/usr/local/bin/omzero"))
        };
        assert!(why(user).contains("root"));
        assert!(why(machine(unit, None)).contains("executable"));
        assert!(
            why(machine(unit, Some("/home/me/omz/target/debug/omzero")))
                .contains("target/debug/omzero")
        );
    }
}
