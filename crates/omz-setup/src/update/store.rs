//! What the updates keep in the database: the admins' settings, the last check, and the audit entries; and telling
//! the admins.

use chrono::{DateTime, NaiveTime, Utc};
use omz_core::{Actor, AppState, Error, settings};
use omz_identity::kc::Keycloak;
use omz_notify::{Kind, Notification};
use omz_update::Release;
use omz_update::job::Requester;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::warn;
use utoipa::ToSchema;
use uuid::Uuid;

/// The settings' key in `omz.settings`.
const SETTINGS: &str = "server.update.settings";
/// The last check's key in `omz.settings`.
const CHECKED: &str = "server.update.checked";
/// Hours between checks unless an admin says otherwise.
pub(crate) const DEFAULT_HOURS: u8 = 6;
/// The maintenance window's start unless an admin says otherwise.
pub(crate) const DEFAULT_WINDOW: &str = "03:00";

/// How the server looks for and installs updates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub(crate) struct UpdateSettings {
    /// Look for a new release on a schedule.
    pub(crate) check: bool,
    /// Hours between checks, 1 to 24.
    pub(crate) check_every_hours: u8,
    /// Install a new release without asking, in the maintenance window. Off by default.
    pub(crate) auto_install: bool,
    /// The maintenance window's start, `HH:MM` in the server's local time: automatic installs start within the hour
    /// after it.
    pub(crate) window: String,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            check: true,
            check_every_hours: DEFAULT_HOURS,
            auto_install: false,
            window: DEFAULT_WINDOW.to_owned(),
        }
    }
}

/// A change to the settings; what is left out stays as it is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct SettingsChange {
    pub(crate) check: Option<bool>,
    /// 1 to 24.
    pub(crate) check_every_hours: Option<u8>,
    pub(crate) auto_install: Option<bool>,
    /// `HH:MM`, 24-hour, the server's local time.
    pub(crate) window: Option<String>,
}

/// `HH:MM` as a time of day.
pub(crate) fn parse_window(text: &str) -> Option<NaiveTime> {
    let (hours, minutes) = text.trim().split_once(':')?;
    let digits = |part: &str| part.len() == 2 && part.bytes().all(|b| b.is_ascii_digit());
    if !digits(hours) || !digits(minutes) {
        return None;
    }
    NaiveTime::from_hms_opt(hours.parse().ok()?, minutes.parse().ok()?, 0)
}

impl SettingsChange {
    /// `settings` with the fields given here, or the first field that is out of range.
    pub(crate) fn apply_to(&self, settings: &UpdateSettings) -> Result<UpdateSettings, Error> {
        let mut next = settings.clone();
        if let Some(check) = self.check {
            next.check = check;
        }
        if let Some(hours) = self.check_every_hours {
            if !(1..=24).contains(&hours) {
                return Err(Error::field(
                    "invalid_hours",
                    "check_every_hours",
                    "Check every 1 to 24 hours, or turn automatic checks off",
                ));
            }
            next.check_every_hours = hours;
        }
        if let Some(auto) = self.auto_install {
            next.auto_install = auto;
        }
        if let Some(window) = &self.window {
            let Some(time) = parse_window(window) else {
                return Err(Error::field(
                    "invalid_window",
                    "window",
                    "Give the window's start as HH:MM, such as 03:00",
                ));
            };
            next.window = time.format("%H:%M").to_string();
        }
        Ok(next)
    }
}

/// What the last check found.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Checked {
    pub(crate) at: Option<DateTime<Utc>>,
    /// The latest release, kept when a later check fails.
    pub(crate) release: Option<Release>,
    /// Why the last check failed.
    pub(crate) error: Option<String>,
    /// The newest version the admins were told about.
    pub(crate) notified: Option<String>,
    /// The version an automatic install last tried, and the local day it tried, so it tries once a night.
    pub(crate) auto_tried: Option<(String, String)>,
    /// Where the last check looked, as `Source::describe` says it.
    pub(crate) source: Option<String>,
}

impl Checked {
    /// What the last check found, as long as it looked where releases come from now.
    /// After `OMZ_RELEASE_BASE` or `OMZ_RELEASE_API` changes, an earlier answer says nothing about the new source.
    pub(crate) fn kept_for(self, source: &str) -> Self {
        if self.source.as_deref() == Some(source) {
            return self;
        }
        Self {
            at: None,
            release: None,
            error: None,
            source: None,
            ..self
        }
    }
}

pub(crate) async fn load_settings(app: &AppState) -> Result<UpdateSettings, Error> {
    Ok(settings::get(app.db()?.pool(), SETTINGS)
        .await?
        .unwrap_or_default())
}

pub(crate) async fn save_settings(app: &AppState, value: &UpdateSettings) -> Result<(), Error> {
    settings::set(app.db()?.pool(), SETTINGS, value).await
}

pub(crate) async fn load_checked(app: &AppState) -> Result<Checked, Error> {
    let checked: Checked = settings::get(app.db()?.pool(), CHECKED)
        .await?
        .unwrap_or_default();
    Ok(checked.kept_for(&super::schedule::source().describe()))
}

pub(crate) async fn save_checked(app: &AppState, value: &Checked) -> Result<(), Error> {
    settings::set(app.db()?.pool(), CHECKED, value).await
}

/// Who asked, as the update job and the audit log keep it.
pub(crate) fn requester(actor: &Actor) -> Requester {
    Requester {
        kind: actor.kind().to_owned(),
        person: actor.person().map(|id| id.to_string()),
    }
}

/// The server itself, for scheduled checks and automatic installs.
pub(crate) fn system() -> Requester {
    Requester {
        kind: "system".to_owned(),
        person: None,
    }
}

/// Appends `action` on the target `server` to the audit log; a failure is logged, never fatal.
pub(crate) async fn audit(app: &AppState, who: &Requester, action: &str, data: &Value) {
    let Ok(db) = app.db() else {
        return;
    };
    let person = who.person.as_deref().and_then(|id| id.parse::<Uuid>().ok());
    let written = sqlx::query(
        "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) \
         VALUES ($1, $2, $3, $4, 'server', $5)",
    )
    .bind(Uuid::now_v7())
    .bind(&who.kind)
    .bind(person)
    .bind(action)
    .bind(data)
    .execute(db.pool())
    .await;
    if let Err(error) = written {
        warn!(%error, action, "cannot write the audit entry");
    }
}

/// The notification the admins get about an update.
pub(crate) fn notice(title: String, body: String, version: &str) -> Notification {
    Notification {
        thread: Some("server.update".to_owned()),
        data: json!({"version": version}),
        ..Notification::new(Kind::ServerUpdate, title, body, "/settings/server#updates")
    }
}

/// Tells every admin: an inbox entry, their open apps, their phones.
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn tell_admins(app: &AppState, notification: Notification) {
    let admins = match Keycloak::new(app).await {
        Ok(kc) => kc.role_users("admin").await,
        Err(error) => Err(error),
    };
    match admins {
        Ok(users) => {
            for user in users {
                omz_notify::send(app, user.id, notification.clone()).await;
            }
        }
        Err(error) => warn!(%error, "cannot find the admins to tell about the update"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_check_from_another_source_is_forgotten() {
        use super::Checked;
        let checked = Checked {
            at: Some(chrono::Utc::now()),
            release: None,
            error: Some("no answer".to_owned()),
            notified: Some("0.2.6".to_owned()),
            auto_tried: None,
            source: Some("file:///srv/mirror".to_owned()),
        };
        assert_eq!(checked.clone().kept_for("file:///srv/mirror"), checked);
        let other = checked.kept_for("GitHub Releases");
        assert_eq!((other.at, other.error, other.source), (None, None, None));
        assert_eq!(
            other.notified.as_deref(),
            Some("0.2.6"),
            "admins are not told twice"
        );
        assert_eq!(
            Checked::default().kept_for("GitHub Releases"),
            Checked::default()
        );
    }
    use chrono::NaiveTime;
    use omz_core::{Actor, Error};
    use uuid::Uuid;

    use super::{SettingsChange, UpdateSettings, notice, parse_window, requester, system};

    #[test]
    fn the_window_is_a_24_hour_time() {
        assert_eq!(parse_window("03:00"), NaiveTime::from_hms_opt(3, 0, 0));
        assert_eq!(parse_window(" 23:59 "), NaiveTime::from_hms_opt(23, 59, 0));
        for bad in ["3:00", "24:00", "12:60", "noon", "", "12:5", "-1:00"] {
            assert_eq!(parse_window(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_change_keeps_what_it_leaves_out_and_refuses_what_is_out_of_range() {
        let before = UpdateSettings::default();
        assert_eq!(
            (
                before.check,
                before.check_every_hours,
                before.auto_install,
                before.window.as_str()
            ),
            (true, 6, false, "03:00")
        );
        assert_eq!(SettingsChange::default().apply_to(&before).unwrap(), before);
        let change = SettingsChange {
            check_every_hours: Some(12),
            auto_install: Some(true),
            window: Some("04:30".to_owned()),
            ..SettingsChange::default()
        };
        let after = change.apply_to(&before).unwrap();
        assert_eq!(
            (
                after.check,
                after.check_every_hours,
                after.auto_install,
                after.window.as_str()
            ),
            (true, 12, true, "04:30")
        );
        let off = SettingsChange {
            check: Some(false),
            ..SettingsChange::default()
        };
        assert!(!off.apply_to(&after).unwrap().check);
        for hours in [0, 25] {
            let bad = SettingsChange {
                check_every_hours: Some(hours),
                ..SettingsChange::default()
            };
            assert!(
                matches!(bad.apply_to(&before), Err(Error::Invalid { fields, .. }) if fields.contains_key("check_every_hours"))
            );
        }
        let bad = SettingsChange {
            window: Some("25:00".to_owned()),
            ..SettingsChange::default()
        };
        assert!(
            matches!(bad.apply_to(&before), Err(Error::Invalid { fields, .. }) if fields.contains_key("window"))
        );
        let unknown = serde_json::from_str::<SettingsChange>(r#"{"every":3}"#);
        assert!(unknown.is_err());
    }

    #[test]
    fn requesters_and_notices_name_who_and_where() {
        let id = Uuid::now_v7();
        let user = Actor::User {
            id,
            email: "a@example.com".into(),
            roles: vec!["admin".into()],
        };
        let who = requester(&user);
        assert_eq!(
            (who.kind.as_str(), who.person),
            ("user", Some(id.to_string()))
        );
        assert_eq!(requester(&Actor::LocalRoot).kind, "local_root");
        assert_eq!(system().kind, "system");
        let note = notice("New".into(), "Body".into(), "0.2.5");
        assert_eq!(note.url, "/settings/server#updates");
        assert_eq!(note.data["version"], "0.2.5");
    }
}
