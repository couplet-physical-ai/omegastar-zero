//! The `server.update.*` operations: the version this server runs, the latest release, Check now, Update now.
//! And the settings. Admins, agents over MCP and `omzero server update …` all use them.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::{Actor, Error, Mode};
use omz_update::{CURRENT, Judgement};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::{OpenApi, ToSchema};

use super::apply::{self, Machine, RunView, current_run};
use super::schedule::{self, judge, next_check, source};
use super::store::{
    Checked, SettingsChange, UpdateSettings, audit, load_checked, load_settings, requester,
    save_settings,
};
use crate::machine::Setup;

const ADMIN: &str = "platform:admin";
/// How much of the release notes the status carries.
const EXCERPT: usize = 600;

#[derive(OpenApi)]
#[openapi(paths(status, check, apply, settings, settings_set))]
pub(crate) struct UpdateApi;

pub(crate) fn router(setup: Setup) -> Router {
    Router::new()
        .route("/api/v1/server/update", get(status))
        .route("/api/v1/server/update/check", post(check))
        .route("/api/v1/server/update/apply", post(apply))
        .route(
            "/api/v1/server/update/settings",
            get(settings).patch(settings_set),
        )
        .with_state(setup)
}

/// The latest release the last check found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct LatestView {
    pub(crate) version: String,
    /// When it was published (RFC 3339).
    pub(crate) published_at: Option<String>,
    /// The start of its release notes (Markdown).
    pub(crate) notes: String,
    /// Where the full notes are.
    pub(crate) notes_url: Option<String>,
}

/// Whether this server can install releases itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct SelfUpdate {
    pub(crate) supported: bool,
    /// Why not, when it cannot: then the installer updates it.
    pub(crate) reason: Option<String>,
}

/// The server's version, the latest release, the update running or last run, and the settings.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub(crate) struct UpdateView {
    /// The version this server runs.
    pub(crate) current: String,
    /// The latest release the last check found; null before the first check.
    pub(crate) latest: Option<LatestView>,
    /// Whether `latest` is newer than `current`.
    pub(crate) available: bool,
    /// Whether Update now can install `latest`.
    pub(crate) installable: bool,
    /// Why `latest` needs the installer, or why this server cannot update itself.
    pub(crate) blocked: Option<String>,
    pub(crate) checked_at: Option<DateTime<Utc>>,
    /// Why the last check failed; `latest` is then what an earlier check found.
    pub(crate) check_error: Option<String>,
    /// When the next scheduled check runs; null with automatic checks off.
    pub(crate) next_check: Option<DateTime<Utc>>,
    /// Where releases come from: GitHub Releases, or the `OMZ_RELEASE_BASE` or `OMZ_RELEASE_API` given.
    pub(crate) source: String,
    pub(crate) self_update: SelfUpdate,
    /// The update running or last run.
    pub(crate) run: Option<RunView>,
    pub(crate) settings: UpdateSettings,
}

/// What Update now installs: the latest release, which must be `version` when given.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct ApplyRequest {
    /// The version the admin saw; the update stops when the latest release is another one.
    pub(crate) version: Option<String>,
}

type Answer<T> = Result<T, Error>;

/// The view from what is known, without asking the source.
pub(crate) fn view(
    config: &omz_core::Config,
    checked: &Checked,
    settings: UpdateSettings,
    machine: &Machine,
) -> UpdateView {
    let judgement = checked.release.as_ref().map(judge);
    let install = apply::install(machine);
    let (available, manual) = match &judgement {
        Some(Ok(Judgement::Newer)) => (true, None),
        Some(Ok(Judgement::Manual { reason })) => (true, Some(reason.clone())),
        Some(Err(why)) => (false, Some(why.clone())),
        Some(Ok(Judgement::UpToDate)) | None => (false, None),
    };
    let unsupported = install.as_ref().err().cloned();
    let installable = available && manual.is_none() && unsupported.is_none();
    UpdateView {
        current: CURRENT.to_owned(),
        latest: checked.release.as_ref().map(|release| LatestView {
            version: release.version.clone(),
            published_at: release.published_at.clone(),
            notes: release.excerpt(EXCERPT),
            notes_url: release.notes_url.clone(),
        }),
        available,
        installable,
        blocked: manual.or_else(|| unsupported.clone().filter(|_| available)),
        checked_at: checked.at,
        check_error: checked.error.clone(),
        next_check: next_check(&settings, checked.at),
        source: source().describe(),
        self_update: SelfUpdate {
            supported: unsupported.is_none(),
            reason: unsupported,
        },
        run: current_run(config),
        settings,
    }
}

async fn current(setup: &Setup) -> Answer<UpdateView> {
    let app = setup.app();
    let checked = load_checked(app).await?;
    let settings = load_settings(app).await?;
    Ok(view(app.config(), &checked, settings, &Machine::this()))
}

/// A `409` with its own hint.
fn refuse(code: &'static str, message: String, hint: &'static str) -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code,
        message,
        hint,
    }
}

fn ready(setup: &Setup) -> Answer<()> {
    if setup.app().mode() == Mode::Ready {
        Ok(())
    } else {
        Err(refuse(
            "setup_incomplete",
            "the server is still being set up".to_owned(),
            "Finish setup first.",
        ))
    }
}

const FOLLOW: &str = "Follow it with server.update.status.";
const INSTALLER: &str = "Update this server with the installer; see docs/upgrade.md.";
const LATER: &str = "Check again later.";

#[utoipa::path(get, path = "/api/v1/server/update", tag = "server", operation_id = "server.update.status",
    summary = "Show the version this server runs, the latest release, the update running or last run and the update \
    settings (admin)",
    description = "`latest` is what the last check found; `checked_at` says when. `installable` is true when Update \
    now can install it; `blocked` says why not. `run.phase` follows an update: downloading, verifying, unpacking, \
    restarting, health_check, rolling_back, then finished with `run.outcome` done, rolled_back or failed.",
    responses((status = 200, body = UpdateView)))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn status(State(setup): State<Setup>, actor: Actor) -> Answer<Json<UpdateView>> {
    actor.require(ADMIN)?;
    ready(&setup)?;
    Ok(Json(current(&setup).await?))
}

#[utoipa::path(post, path = "/api/v1/server/update/check", tag = "server", operation_id = "server.update.check",
    summary = "Look for a new release now (admin)",
    description = "Asks GitHub Releases, or the release directory in `OMZ_RELEASE_BASE`, for the latest release and \
    answers the status. A failed check keeps what the last one found and says why in `check_error`.",
    responses((status = 200, body = UpdateView)))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn check(State(setup): State<Setup>, actor: Actor) -> Answer<Json<UpdateView>> {
    actor.require(ADMIN)?;
    ready(&setup)?;
    let checked = schedule::check(setup.app()).await?;
    let data = json!({
        "latest": checked.release.as_ref().map(|release| &release.version),
        "error": checked.error,
    });
    audit(
        setup.app(),
        &requester(&actor),
        "server.update.check",
        &data,
    )
    .await;
    Ok(Json(current(&setup).await?))
}

#[utoipa::path(post, path = "/api/v1/server/update/apply", tag = "server", operation_id = "server.update.apply",
    summary = "Install the latest release now: download, check, switch, restart; roll back when it does not come up \
    (admin)",
    description = "Checks again first. Installs only a newer release of the same major version that does not ask for \
    the installer. Runs in the background: follow `run` in server.update.status. The server restarts, so requests \
    fail for a few seconds; the new server answers with its version in `/healthz`. When it does not answer within \
    the time allowed (two minutes by default), the previous release runs again and `run.detail` says why.",
    request_body(content = Option<ApplyRequest>),
    responses((status = 202, body = UpdateView),
        (status = 409, description = "update_running, update_unavailable, update_manual, update_unsupported, \
        update_version_changed or setup_incomplete")))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn apply(
    State(setup): State<Setup>,
    actor: Actor,
    body: Option<Json<ApplyRequest>>,
) -> Answer<(StatusCode, Json<UpdateView>)> {
    actor.require(ADMIN)?;
    ready(&setup)?;
    if apply::running(setup.app().config()) {
        return Err(refuse(
            "update_running",
            "an update is already running".to_owned(),
            FOLLOW,
        ));
    }
    let install = apply::install(&Machine::this())
        .map_err(|why| refuse("update_unsupported", why, INSTALLER))?;
    let checked = schedule::check(setup.app()).await?;
    let Some(release) = checked.release else {
        let why = checked
            .error
            .unwrap_or_else(|| "no release was found".to_owned());
        return Err(refuse("update_unavailable", why, LATER));
    };
    let wanted = body.and_then(|Json(body)| body.version);
    if let Some(wanted) = wanted.filter(|wanted| wanted.trim_start_matches('v') != release.version)
    {
        return Err(refuse(
            "update_version_changed",
            format!("the latest release is {}, not {wanted}", release.version),
            "Read server.update.status and ask for the version it names.",
        ));
    }
    match judge(&release).map_err(|why| refuse("update_unavailable", why, LATER))? {
        Judgement::Newer => {}
        Judgement::UpToDate => {
            let why = format!(
                "this server already runs {CURRENT}, and the latest release is {}",
                release.version
            );
            return Err(refuse("update_unavailable", why, LATER));
        }
        Judgement::Manual { reason } => return Err(refuse("update_manual", reason, INSTALLER)),
    }
    if !apply::start(&setup, install, release, requester(&actor)) {
        return Err(refuse(
            "update_running",
            "an update is already running".to_owned(),
            FOLLOW,
        ));
    }
    Ok((StatusCode::ACCEPTED, Json(current(&setup).await?)))
}

#[utoipa::path(get, path = "/api/v1/server/update/settings", tag = "server",
    operation_id = "server.update.settings", summary = "Show how the server looks for and installs updates (admin)",
    responses((status = 200, body = UpdateSettings)))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn settings(
    State(setup): State<Setup>,
    actor: Actor,
) -> Answer<Json<UpdateSettings>> {
    actor.require(ADMIN)?;
    ready(&setup)?;
    Ok(Json(load_settings(setup.app()).await?))
}

#[utoipa::path(patch, path = "/api/v1/server/update/settings", tag = "server",
    operation_id = "server.update.settings_set",
    summary = "Change how the server looks for and installs updates (admin)",
    description = "Fields left out stay as they are. `check` turns the scheduled checks on or off; \
    `check_every_hours` is 1 to 24 (6 by default). `auto_install` installs a new release without asking, in the hour \
    after `window` (`HH:MM`, the server's local time, 03:00 by default); it is off by default.",
    request_body = SettingsChange,
    responses((status = 200, body = UpdateSettings),
        (status = 400, description = "invalid_hours or invalid_window, naming the field")))]
#[cfg_attr(test, mutants::skip)]
pub(crate) async fn settings_set(
    State(setup): State<Setup>,
    actor: Actor,
    Json(change): Json<SettingsChange>,
) -> Answer<Json<UpdateSettings>> {
    actor.require(ADMIN)?;
    ready(&setup)?;
    let app = setup.app();
    let next = change.apply_to(&load_settings(app).await?)?;
    save_settings(app, &next).await?;
    audit(
        app,
        &requester(&actor),
        "server.update.settings",
        &json!(next),
    )
    .await;
    Ok(Json(next))
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;

    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request, StatusCode};
    use chrono::Utc;
    use omz_core::{Actor, Config, Mode};
    use omz_update::{Manifest, Release};
    use serde_json::Value;
    use tower::ServiceExt;
    use utoipa::OpenApi;
    use uuid::Uuid;

    use super::{UpdateApi, router, view};
    use crate::testing::fixture;
    use crate::update::apply::Machine;
    use crate::update::store::{Checked, UpdateSettings};

    const METHODS: [&str; 5] = ["get", "put", "post", "delete", "patch"];

    /// Each operation and the command that runs it.
    const OPERATIONS: &[(&str, &str, &str, &str)] = &[
        (
            "GET",
            "/api/v1/server/update",
            "server.update.status",
            "omzero server update status",
        ),
        (
            "POST",
            "/api/v1/server/update/check",
            "server.update.check",
            "omzero server update check",
        ),
        (
            "POST",
            "/api/v1/server/update/apply",
            "server.update.apply",
            "omzero server update apply",
        ),
        (
            "GET",
            "/api/v1/server/update/settings",
            "server.update.settings",
            "omzero server update settings",
        ),
        (
            "PATCH",
            "/api/v1/server/update/settings",
            "server.update.settings_set",
            "omzero server update settings set",
        ),
    ];

    fn operations() -> Vec<(String, String, String)> {
        let doc = serde_json::to_value(UpdateApi::openapi()).unwrap();
        let mut found = Vec::new();
        for (path, item) in doc["paths"].as_object().unwrap() {
            for method in METHODS {
                if let Some(id) = item.get(method).and_then(|op| op["operationId"].as_str()) {
                    found.push((method.to_ascii_uppercase(), path.clone(), id.to_owned()));
                }
            }
        }
        found
    }

    fn normalize(text: &str) -> String {
        text.replace(['_', '-'], ".").to_ascii_lowercase()
    }

    #[test]
    fn every_update_operation_is_a_tool_and_a_command() {
        let ops = operations();
        assert_eq!(ops.len(), OPERATIONS.len());
        for (method, path, id, command) in OPERATIONS {
            assert!(
                ops.iter()
                    .any(|(m, p, i)| m == method && p == path && i == id),
                "{method} {path} is not {id}"
            );
            let words: Vec<&str> = command.split_whitespace().skip(1).collect();
            assert_eq!(normalize(&words.join(".")), normalize(id), "{command}");
            assert!(
                id.starts_with("server.update."),
                "{id} is an MCP tool of the server tag"
            );
        }
    }

    fn admin() -> Actor {
        Actor::User {
            id: Uuid::nil(),
            email: "a@example.com".into(),
            roles: vec!["admin".into()],
        }
    }

    #[tokio::test]
    async fn the_router_serves_every_operation_and_nothing_undocumented() {
        let fixture = fixture(&[]);
        let documented: BTreeSet<(String, String)> =
            operations().into_iter().map(|(m, p, _)| (m, p)).collect();
        let paths: BTreeSet<String> = documented.iter().map(|(_, p)| p.clone()).collect();
        for path in paths {
            for method in METHODS {
                let method = method.to_ascii_uppercase();
                let mut request = Request::builder()
                    .method(Method::from_bytes(method.as_bytes()).unwrap())
                    .uri(&path)
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap();
                request.extensions_mut().insert(admin());
                let response = router(fixture.setup.clone())
                    .oneshot(request)
                    .await
                    .unwrap();
                let code = response.status();
                let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
                let served =
                    code != StatusCode::METHOD_NOT_ALLOWED && code != StatusCode::NOT_FOUND;
                let named = documented.contains(&(method.clone(), path.clone()));
                assert_eq!(served, named, "{method} {path}: {code}");
                if named {
                    let error: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(
                        error["error"]["code"], "setup_incomplete",
                        "{method} {path}"
                    );
                }
            }
        }
        assert_eq!(fixture.setup.app().mode(), Mode::Setup);
    }

    fn release(version: &str) -> Release {
        Release {
            version: version.to_owned(),
            notes: "Fixes".to_owned(),
            notes_url: Some("https://example.com/notes".to_owned()),
            published_at: Some("2026-12-20T03:00:00Z".to_owned()),
            assets: BTreeMap::new(),
            base: None,
            manifest: None,
        }
    }

    fn managed() -> Machine {
        Machine {
            root: true,
            unit: Some("omegastar-zero.service".to_owned()),
            exe: Some(PathBuf::from(
                "/usr/local/lib/omegastar-zero/versions/0.2.4+aaaaaaaa/omzero",
            )),
        }
    }

    #[test]
    fn the_status_says_what_is_new_and_whether_it_installs_here() {
        let dir = tempfile::tempdir().unwrap();
        let config = Config {
            data_dir: dir.path().to_owned(),
            ..Config::default()
        };
        let none = view(
            &config,
            &Checked::default(),
            UpdateSettings::default(),
            &managed(),
        );
        assert_eq!(
            (none.available, none.installable, none.latest),
            (false, false, None)
        );
        assert!(none.self_update.supported);
        assert!(none.next_check.is_some());
        assert_eq!(none.source, "GitHub Releases");
        let checked = Checked {
            at: Some(Utc::now()),
            release: Some(release("0.999.0")),
            ..Checked::default()
        };
        let newer = view(&config, &checked, UpdateSettings::default(), &managed());
        assert_eq!(
            (newer.available, newer.installable, newer.blocked.as_deref()),
            (true, true, None)
        );
        assert_eq!(
            newer.latest.as_ref().map(|l| l.notes.as_str()),
            Some("Fixes")
        );
        let dev = Machine {
            exe: Some(PathBuf::from("/srv/omz/target/debug/omzero")),
            ..managed()
        };
        let here = view(&config, &checked, UpdateSettings::default(), &dev);
        assert!(!here.installable);
        assert!(!here.self_update.supported);
        assert!(
            here.blocked.unwrap().contains("not from a release"),
            "the reason shows when there is something new"
        );
        let manual = Checked {
            release: Some(Release {
                manifest: Some(Manifest {
                    version: "0.999.0".to_owned(),
                    manual: true,
                    ..Manifest::default()
                }),
                ..release("0.999.0")
            }),
            ..Checked::default()
        };
        let marked = view(&config, &manual, UpdateSettings::default(), &managed());
        assert_eq!((marked.available, marked.installable), (true, false));
        assert!(marked.blocked.unwrap().contains("manual upgrade"));
        let older = Checked {
            release: Some(release("0.0.1")),
            ..Checked::default()
        };
        let current = view(&config, &older, UpdateSettings::default(), &dev);
        assert_eq!((current.available, current.blocked), (false, None));
    }
}
