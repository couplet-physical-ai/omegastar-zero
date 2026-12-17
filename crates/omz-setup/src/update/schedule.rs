//! The background side of updates.
//! It checks for a release every few hours and tells the admins once per new version.
//! It installs one in the maintenance window when they asked for that.
//! After a restart, it writes how the last update ended to the audit log.

use std::env;
use std::path::Path;
use std::time::Duration;

use chrono::{DateTime, Local, NaiveTime, TimeDelta, Utc};
use omz_core::{AppState, Error, Mode};
use omz_update::job::{Job, Outcome};
use omz_update::release::latest;
use omz_update::{CURRENT, Judgement, Release, Source, Version};
use serde_json::json;
use tokio::time::sleep;
use tracing::warn;

use super::apply::{self, Machine};
use super::store::{
    Checked, UpdateSettings, audit, load_checked, load_settings, notice, parse_window,
    save_checked, system, tell_admins,
};
use crate::machine::Setup;

/// How often the schedule looks at the clock.
const TICK: Duration = Duration::from_mins(1);
/// How often the start-up looks at the job file while the update unit is still checking.
const JOB_POLL: Duration = Duration::from_secs(2);
/// How long a maintenance window lasts.
const WINDOW: TimeDelta = TimeDelta::hours(1);

/// Where this server takes its releases from: `OMZ_RELEASE_BASE`, `OMZ_RELEASE_API` or GitHub.
pub(crate) fn source() -> Source {
    Source::from_env(|name| env::var(name).ok())
}

/// How `release` stands for this server.
pub(crate) fn judge(release: &Release) -> Result<Judgement, String> {
    let current: Version = CURRENT
        .parse()
        .map_err(|error: omz_update::UpdateError| error.chain())?;
    Judgement::of(&current, release).map_err(|error| error.chain())
}

/// Asks the source for the latest release, saves what it found and tells the admins about a new version once.
pub(crate) async fn check(app: &AppState) -> Result<Checked, Error> {
    let mut checked = load_checked(app).await?;
    let source = source();
    checked.source = Some(source.describe());
    match latest(app.http(), &source).await {
        Ok(release) => {
            checked.release = Some(release);
            checked.error = None;
        }
        Err(error) => {
            warn!(error = %error.chain(), "cannot check for a new release");
            checked.error = Some(error.chain());
        }
    }
    checked.at = Some(Utc::now());
    if let Some((release, judgement)) = news(&checked) {
        let version = release.version.clone();
        let (title, body) = announcement(&version, &judgement);
        tell_admins(app, notice(title, body, &version)).await;
        checked.notified = Some(version);
    }
    save_checked(app, &checked).await?;
    Ok(checked)
}

/// The release the admins have not heard about yet, when it is newer.
fn news(checked: &Checked) -> Option<(&Release, Judgement)> {
    let release = checked.release.as_ref()?;
    if checked.notified.as_deref() == Some(release.version.as_str()) {
        return None;
    }
    match judge(release).ok()? {
        Judgement::UpToDate => None,
        judgement @ (Judgement::Newer | Judgement::Manual { .. }) => Some((release, judgement)),
    }
}

fn announcement(version: &str, judgement: &Judgement) -> (String, String) {
    let title = format!("Omegastar Zero {version} is available");
    let body = match judgement {
        Judgement::Manual { reason } => format!("This server runs {CURRENT}. {reason}."),
        Judgement::Newer | Judgement::UpToDate => {
            format!("This server runs {CURRENT}. Update it from Settings, Server, Updates.")
        }
    };
    (title, body)
}

/// Whether a scheduled check is due: never checked, or the last one `hours` ago or more.
pub(crate) fn due(at: Option<DateTime<Utc>>, hours: u8, now: DateTime<Utc>) -> bool {
    at.is_none_or(|at| now - at >= TimeDelta::hours(i64::from(hours)))
}

/// When the next scheduled check runs.
pub(crate) fn next_check(
    settings: &UpdateSettings,
    at: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    if !settings.check {
        return None;
    }
    let after = at.map_or_else(Utc::now, |at| {
        at + TimeDelta::hours(i64::from(settings.check_every_hours))
    });
    Some(after.max(Utc::now()))
}

/// Whether `time` falls in the hour that starts at `window`, across midnight too.
pub(crate) fn in_window(time: NaiveTime, window: NaiveTime) -> bool {
    let since = time.signed_duration_since(window);
    let since = if since < TimeDelta::zero() {
        since + TimeDelta::days(1)
    } else {
        since
    };
    since < WINDOW
}

/// The release to install on its own now: automatic installs on, in the window, newer and allowed.
/// Each version is tried once per local day.
fn automatic(
    settings: &UpdateSettings,
    checked: &Checked,
    now: DateTime<Local>,
) -> Option<Release> {
    let window = parse_window(&settings.window)?;
    if !settings.auto_install || !in_window(now.time(), window) {
        return None;
    }
    let release = checked.release.as_ref()?;
    let today = now.date_naive().to_string();
    let tried = checked.auto_tried.as_ref();
    if tried.is_some_and(|(version, day)| *version == release.version && *day == today) {
        return None;
    }
    (judge(release).ok()? == Judgement::Newer).then(|| release.clone())
}

/// Runs for the life of the daemon once the server is set up.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn run(setup: Setup) {
    record_outcome(setup.app()).await;
    loop {
        sleep(TICK).await;
        if setup.app().mode() != Mode::Ready {
            continue;
        }
        if let Err(error) = tick(&setup).await {
            warn!(%error, "the update schedule failed this time");
        }
    }
}

#[cfg_attr(test, mutants::skip)]
async fn tick(setup: &Setup) -> Result<(), Error> {
    let app = setup.app();
    let settings = load_settings(app).await?;
    let mut checked = load_checked(app).await?;
    if settings.check && due(checked.at, settings.check_every_hours, Utc::now()) {
        checked = check(app).await?;
    }
    match automatic(&settings, &checked, Local::now()) {
        Some(release) => install_now(setup, checked, release).await,
        None => Ok(()),
    }
}

/// Installs `release` in the maintenance window, once a night.
#[cfg_attr(test, mutants::skip)]
async fn install_now(setup: &Setup, mut checked: Checked, release: Release) -> Result<(), Error> {
    checked.auto_tried = Some((
        release.version.clone(),
        Local::now().date_naive().to_string(),
    ));
    save_checked(setup.app(), &checked).await?;
    begin(setup, release);
    Ok(())
}

#[cfg_attr(test, mutants::skip)]
fn begin(setup: &Setup, release: Release) {
    match apply::install(&Machine::this()) {
        Ok(install) => {
            apply::start(setup, install, release, system());
        }
        Err(why) => warn!(%why, "cannot install the update automatically"),
    }
}

/// After a restart: waits for the update unit to finish the job, then writes how it ended to the audit log and tells
/// the admins, once.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn record_outcome(app: &AppState) {
    let path = Job::path(&app.config().data_dir);
    while let Some(job) = unrecorded(&path) {
        if app.db().is_err() {
            return;
        }
        if job.in_flight() {
            sleep(JOB_POLL).await;
            continue;
        }
        mark(app, job, &path).await;
        return;
    }
}

/// The job whose outcome is not in the audit log yet.
fn unrecorded(path: &Path) -> Option<Job> {
    match Job::load(path) {
        Ok(job) => job.filter(|job| !job.recorded),
        Err(error) => {
            warn!(error = %error.chain(), "cannot read the update job");
            None
        }
    }
}

/// Writes the outcome to the audit log, tells the admins and marks the job recorded.
#[cfg_attr(test, mutants::skip)]
async fn mark(app: &AppState, mut job: Job, path: &Path) {
    tell(app, &job).await;
    job.recorded = true;
    if let Err(error) = job.save(path) {
        warn!(error = %error.chain(), "cannot mark the update as recorded");
    }
}

async fn tell(app: &AppState, job: &Job) {
    let (action, title) = match job.outcome {
        Some(Outcome::Done) => (
            "server.update.done",
            format!("Omegastar Zero {} is running", job.to.version),
        ),
        Some(Outcome::RolledBack) => (
            "server.update.rolled_back",
            format!("The update to {} was rolled back", job.to.version),
        ),
        Some(Outcome::Failed) | None => (
            "server.update.failed",
            format!("The update to {} failed", job.to.version),
        ),
    };
    let data = json!({"from": job.from.version, "to": job.to.version, "reason": job.detail, "job": job.id});
    audit(app, &job.requester, action, &data).await;
    tell_admins(app, notice(title, job.detail.clone(), &job.to.version)).await;
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use chrono::{Local, NaiveTime, TimeDelta, TimeZone, Utc};
    use omz_update::{Judgement, Release};

    use super::{announcement, automatic, due, in_window, news, next_check};
    use crate::update::store::{Checked, UpdateSettings};

    fn release(version: &str) -> Release {
        Release {
            version: version.to_owned(),
            notes: String::new(),
            notes_url: None,
            published_at: None,
            assets: BTreeMap::new(),
            base: None,
            manifest: None,
        }
    }

    fn time(hours: u32, minutes: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(hours, minutes, 0).unwrap()
    }

    #[test]
    fn a_check_is_due_after_the_interval() {
        let now = Utc::now();
        assert!(due(None, 6, now));
        assert!(!due(Some(now - TimeDelta::hours(5)), 6, now));
        assert!(due(Some(now - TimeDelta::hours(6)), 6, now));
        assert!(due(Some(now - TimeDelta::hours(2)), 1, now));
        let settings = UpdateSettings::default();
        assert!(next_check(&settings, None).is_some());
        let later = next_check(&settings, Some(now)).unwrap();
        assert!(later - now >= TimeDelta::hours(5), "{later}");
        let off = UpdateSettings {
            check: false,
            ..UpdateSettings::default()
        };
        assert_eq!(next_check(&off, Some(now)), None);
    }

    #[test]
    fn the_window_is_the_hour_after_its_start_across_midnight() {
        assert!(in_window(time(3, 0), time(3, 0)));
        assert!(in_window(time(3, 59), time(3, 0)));
        assert!(!in_window(time(4, 0), time(3, 0)));
        assert!(!in_window(time(2, 59), time(3, 0)));
        assert!(in_window(time(0, 10), time(23, 30)));
        assert!(!in_window(time(0, 30), time(23, 30)));
    }

    #[test]
    fn automatic_installs_run_once_a_night_in_the_window_for_allowed_releases() {
        let on = UpdateSettings {
            auto_install: true,
            ..UpdateSettings::default()
        };
        let checked = Checked {
            release: Some(release("99.0.0")),
            ..Checked::default()
        };
        let night = Local.with_ymd_and_hms(2026, 12, 20, 3, 15, 0).unwrap();
        assert_eq!(
            automatic(&on, &checked, night),
            None,
            "a new major version waits for a person"
        );
        let minor = Checked {
            release: Some(release("0.999.0")),
            ..Checked::default()
        };
        assert_eq!(
            automatic(&on, &minor, night).map(|r| r.version),
            Some("0.999.0".to_owned())
        );
        assert_eq!(
            automatic(&UpdateSettings::default(), &minor, night),
            None,
            "off by default"
        );
        let noon = Local.with_ymd_and_hms(2026, 12, 20, 12, 0, 0).unwrap();
        assert_eq!(automatic(&on, &minor, noon), None);
        let tried = Checked {
            auto_tried: Some(("0.999.0".to_owned(), "2026-12-20".to_owned())),
            ..minor
        };
        assert_eq!(automatic(&on, &tried, night), None);
        let next_night = Local.with_ymd_and_hms(2026, 12, 21, 3, 5, 0).unwrap();
        assert!(automatic(&on, &tried, next_night).is_some());
        let old = Checked {
            release: Some(release("0.0.1")),
            ..Checked::default()
        };
        assert_eq!(automatic(&on, &old, night), None);
    }

    #[test]
    fn admins_hear_about_a_new_version_once() {
        let mut checked = Checked {
            release: Some(release("0.999.0")),
            ..Checked::default()
        };
        let (found, judgement) = news(&checked).unwrap();
        assert_eq!(
            (found.version.as_str(), &judgement),
            ("0.999.0", &Judgement::Newer)
        );
        let (title, body) = announcement("0.999.0", &judgement);
        assert_eq!(title, "Omegastar Zero 0.999.0 is available");
        assert!(
            body.ends_with("Update it from Settings, Server, Updates."),
            "{body}"
        );
        checked.notified = Some("0.999.0".to_owned());
        assert!(news(&checked).is_none());
        checked.release = Some(release("99.0.0"));
        let (_, manual) = news(&checked).unwrap();
        let (_, body) = announcement("99.0.0", &manual);
        assert!(body.contains("new major version"), "{body}");
        checked.release = Some(release("0.0.1"));
        assert!(news(&checked).is_none());
        checked.release = None;
        assert!(news(&checked).is_none());
    }
}
