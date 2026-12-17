//! Running Sign: `sign.info` for everyone, and the `sign.admin_*` operations: install, on and off, remove,
//! reconfigure (webhook address, SMTP), people and the signing certificate.
//! Logs, backups and restores are `services.logs`, `services.backup` and `services.restore` of module `sign`.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error, Result, audit, settings};
use omz_runtime::Health;
use omz_runtime::images::DOCUMENSO;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{OpenApi, ToSchema};

use crate::api::{Need, caller, require_admin};
use crate::cert::{self, Certificate};
use crate::engine::{
    self, HOOK_URL_SETTING, PUBLIC_URL_SETTING_SIGN, Phase, Smtp, State as Engine, Switch,
};
use crate::model::invalid;
use crate::{ADMIN, READ, WRITE, documents, people};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sign/info", get(info))
        .route("/api/v1/sign/admin/status", get(admin_status))
        .route("/api/v1/sign/admin/install", post(admin_install))
        .route("/api/v1/sign/admin/enable", post(admin_enable))
        .route("/api/v1/sign/admin/disable", post(admin_disable))
        .route("/api/v1/sign/admin/remove", post(admin_remove))
        .route("/api/v1/sign/admin/reconfigure", post(admin_reconfigure))
        .route("/api/v1/sign/admin/sync", post(admin_sync))
        .route(
            "/api/v1/sign/admin/certificate",
            get(admin_certificate_get)
                .put(admin_certificate_set)
                .delete(admin_certificate_reset),
        )
}

#[derive(OpenApi)]
#[openapi(paths(
    info,
    admin_status,
    admin_install,
    admin_enable,
    admin_disable,
    admin_remove,
    admin_reconfigure,
    admin_sync,
    admin_certificate_get,
    admin_certificate_set,
    admin_certificate_reset
))]
pub(crate) struct AdminApi;

/// Whether you have an account in the engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct You {
    pub(crate) ready: bool,
}

/// What you may do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Can {
    pub(crate) read: bool,
    pub(crate) write: bool,
    pub(crate) admin: bool,
}

/// How many of your documents have each status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Counts {
    pub(crate) draft: u64,
    pub(crate) pending: u64,
    pub(crate) completed: u64,
    pub(crate) declined: u64,
    pub(crate) voided: u64,
}

/// Sign for its users.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Info {
    /// `installing`, `running`, `stopped` or `failed`.
    pub(crate) status: String,
    pub(crate) enabled: bool,
    /// Where recipients open signing links.
    pub(crate) public_url: Option<String>,
    /// Whether the server can email recipients (distribution email).
    pub(crate) email: bool,
    pub(crate) you: You,
    pub(crate) can: Can,
    pub(crate) counts: Option<Counts>,
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/info",
    operation_id = "sign.info",
    tag = "sign",
    summary = "Whether Sign runs, where signing links open and what you may do",
    description = "Says whether Sign is installed and running, the address recipients open signing links at, whether email \
                   distribution works, whether your signing account exists, your permissions and how many of your documents \
                   are drafts, pending, completed, declined and voided. 404 sign_not_installed before an admin installs it.",
    responses((status = 200, description = "Sign", body = Info))
)]
async fn info(State(app): State<AppState>, actor: Actor) -> Result<Json<Info>> {
    actor.require(READ)?;
    let state = engine::load(&app).await?;
    if state.phase == Phase::Absent {
        return Err(engine::not_installed());
    }
    let status = match state.phase {
        Phase::Installing => "installing",
        Phase::Failed => "failed",
        Phase::Installed if state.enabled => "running",
        Phase::Installed | Phase::Absent => "stopped",
    };
    let mut counts = None;
    let mut ready = false;
    if status == "running"
        && let Ok(me) = caller(&app, &actor, Need::Read).await
    {
        ready = true;
        if let Ok(all) = documents::counts(&me).await {
            let get = |key: &str| all.get(key).copied().unwrap_or(0);
            counts = Some(Counts {
                draft: get("draft"),
                pending: get("pending"),
                completed: get("completed"),
                declined: get("declined"),
                voided: get("voided"),
            });
        }
    }
    Ok(Json(Info {
        status: status.to_owned(),
        enabled: state.enabled,
        public_url: state.public_url,
        email: engine::has_smtp(&app).await?,
        you: You { ready },
        can: Can {
            read: actor.can(READ),
            write: actor.can(WRITE),
            admin: actor.can(ADMIN),
        },
        counts,
    }))
}

/// A problem an admin can fix.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Problem {
    pub(crate) code: String,
    pub(crate) message: String,
    pub(crate) hint: String,
}

/// Sign as an admin sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct AdminStatus {
    pub(crate) phase: Phase,
    pub(crate) enabled: bool,
    /// What an installation is doing now.
    pub(crate) step: Option<String>,
    pub(crate) error: Option<String>,
    /// The pinned engine image.
    pub(crate) image: String,
    /// `ready`, `starting`, `stopped` or `missing`.
    pub(crate) health: String,
    pub(crate) public_url: Option<String>,
    /// Where the engine sends its webhooks.
    pub(crate) hook_url: Option<String>,
    /// SMTP server the engine mails through; the password is never shown.
    pub(crate) smtp: Option<Smtp>,
    /// How many people have a signing account.
    pub(crate) people: i64,
    pub(crate) certificate: Option<Certificate>,
    pub(crate) problem: Option<Problem>,
}

fn health_name(health: Health) -> &'static str {
    match health {
        Health::Ready => "ready",
        Health::Starting => "starting",
        Health::Stopped => "stopped",
        Health::Missing => "missing",
    }
}

/// What an admin should look at, if anything.
pub(crate) fn problem(engine: &Engine, health: Health, hook_url: Option<&str>) -> Option<Problem> {
    let (phase, enabled) = (engine.phase, engine.enabled);
    let problem = |code: &str, message: &str, hint: &str| Problem {
        code: code.to_owned(),
        message: message.to_owned(),
        hint: hint.to_owned(),
    };
    match (phase, enabled, health) {
        (Phase::Failed, _, _) => Some(problem(
            "sign_install_failed",
            "the installation failed",
            "Read the error and services.logs sign, then install again.",
        )),
        (Phase::Installed, true, Health::Missing | Health::Stopped) => Some(problem(
            "sign_engine_down",
            "the signing engine does not run",
            "The server starts it again within a minute; services.logs sign shows why it stopped.",
        )),
        (Phase::Installed, true, _) if hook_url.is_none() => Some(problem(
            "sign_no_webhooks",
            "the engine cannot tell the server when people sign, so no notifications",
            "Set [runtime] daemon_address in server.toml, or sign.admin_reconfigure with a hook_url.",
        )),
        _ => None,
    }
}

async fn status(app: &AppState) -> Result<AdminStatus> {
    let state = engine::load(app).await?;
    let health = if state.phase == Phase::Absent {
        Health::Missing
    } else {
        engine::health(app).await
    };
    let hook_url = engine::hook_url(app).await?;
    let smtp: Option<Smtp> = settings::get(app.db()?.pool(), engine::SMTP_SETTING).await?;
    let problem = problem(&state, health, hook_url.as_deref());
    Ok(AdminStatus {
        phase: state.phase,
        enabled: state.enabled,
        step: state.step,
        error: state.error,
        image: DOCUMENSO.to_owned(),
        health: health_name(health).to_owned(),
        public_url: state.public_url,
        problem,
        hook_url,
        smtp,
        people: people::count(app).await?,
        certificate: cert::current(app).await.ok().flatten(),
    })
}

async fn note(app: &AppState, actor: &Actor, action: &str, data: &Value) -> Result<()> {
    audit::record(app.db()?.pool(), actor, action, "sign", data).await?;
    Ok(())
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/admin/status",
    operation_id = "sign.admin_status",
    tag = "sign",
    summary = "Show whether Sign is installed and running",
    description = "Shows the installation phase and step, the engine's health and pinned image, where signing links open, where \
                   webhooks go, the SMTP server, how many people have a signing account, the signing certificate and any problem.",
    responses((status = 200, description = "Sign", body = AdminStatus))
)]
async fn admin_status(State(app): State<AppState>, actor: Actor) -> Result<Json<AdminStatus>> {
    require_admin(&actor)?;
    Ok(Json(status(&app).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/install",
    operation_id = "sign.admin_install",
    tag = "sign",
    summary = "Install Sign; it runs in the background",
    description = "Installs Sign: a database and role of its own, a self-signed signing certificate, the signing engine on K3s and \
                   its host, then a signing account for every person. It runs in the background; sign.admin_status follows it.",
    responses((status = 202, description = "Installing", body = AdminStatus))
)]
async fn admin_install(
    State(app): State<AppState>,
    actor: Actor,
) -> Result<(StatusCode, Json<AdminStatus>)> {
    require_admin(&actor)?;
    engine::install(&app).await?;
    note(&app, &actor, "sign.install", &json!({})).await?;
    Ok((StatusCode::ACCEPTED, Json(status(&app).await?)))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/enable",
    operation_id = "sign.admin_enable",
    tag = "sign",
    summary = "Start Sign again after sign.admin_disable",
    description = "Starts the signing engine again and waits until it answers. Documents, templates and links are as they were.",
    responses((status = 200, description = "Sign", body = AdminStatus))
)]
async fn admin_enable(State(app): State<AppState>, actor: Actor) -> Result<Json<AdminStatus>> {
    require_admin(&actor)?;
    engine::set_enabled(&app, Switch::On).await?;
    note(&app, &actor, "sign.enable", &json!({})).await?;
    Ok(Json(status(&app).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/disable",
    operation_id = "sign.admin_disable",
    tag = "sign",
    summary = "Stop Sign; its data stays",
    description = "Stops the signing engine: signing links stop working until sign.admin_enable. Documents and templates stay.",
    responses((status = 200, description = "Sign", body = AdminStatus)),
    extensions(("x-omz-destructive" = json!(true)))
)]
async fn admin_disable(State(app): State<AppState>, actor: Actor) -> Result<Json<AdminStatus>> {
    require_admin(&actor)?;
    engine::set_enabled(&app, Switch::Off).await?;
    note(&app, &actor, "sign.disable", &json!({})).await?;
    Ok(Json(status(&app).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/remove",
    operation_id = "sign.admin_remove",
    tag = "sign",
    summary = "Remove the signing engine and its host; the data stays",
    description = "Removes the signing engine and its host. Its database, certificate and people's accounts stay, so installing again \
                   brings every document back.",
    responses((status = 200, description = "Sign", body = AdminStatus)),
    extensions(("x-omz-destructive" = json!(true)))
)]
async fn admin_remove(State(app): State<AppState>, actor: Actor) -> Result<Json<AdminStatus>> {
    require_admin(&actor)?;
    engine::remove(&app).await?;
    note(&app, &actor, "sign.remove", &json!({})).await?;
    Ok(Json(status(&app).await?))
}

/// What `sign.admin_reconfigure` changes.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reconfigure {
    /// Where the engine sends webhooks; empty goes back to the daemon's own address.
    pub(crate) hook_url: Option<String>,
    /// Where recipients open signing links, when they reach the Sign host at another address.
    /// That can be a router's port forward or a proxy in front of the server.
    /// Empty goes back to the Sign host's own address.
    pub(crate) public_url: Option<String>,
    /// The SMTP server for email distribution; `null` keeps it, `{}` without host forgets it.
    pub(crate) smtp: Option<Value>,
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/reconfigure",
    operation_id = "sign.admin_reconfigure",
    tag = "sign",
    summary = "Apply Sign's address, certificate, SMTP server and webhook address again",
    description = "Restarts the signing engine with the current domain, certificate and settings. Give hook_url to send webhooks \
                   elsewhere (empty: the daemon's own address), public_url when recipients reach the Sign host at another address \
                   (a port forward or a proxy; empty: automatic), and smtp {host, port, username, password, secure, from_address, \
                   from_name} to email recipients ({} forgets it).",
    request_body = Reconfigure,
    responses((status = 200, description = "Sign", body = AdminStatus))
)]
async fn admin_reconfigure(
    State(app): State<AppState>,
    actor: Actor,
    Json(body): Json<Reconfigure>,
) -> Result<Json<AdminStatus>> {
    require_admin(&actor)?;
    if let Some(url) = &body.hook_url {
        let fine = url.is_empty() || url.starts_with("http://") || url.starts_with("https://");
        if !fine {
            return Err(invalid("hook_url", "is an http(s) address"));
        }
        settings::set(app.db()?.pool(), HOOK_URL_SETTING, url).await?;
    }
    if let Some(url) = &body.public_url {
        let fine = url.is_empty() || url.starts_with("https://") || url.starts_with("http://");
        if !fine {
            return Err(invalid("public_url", "is an http(s) address"));
        }
        settings::set(app.db()?.pool(), PUBLIC_URL_SETTING_SIGN, url).await?;
    }
    if let Some(smtp) = body.smtp {
        let forget = smtp
            .get("host")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
        let parsed = if forget {
            None
        } else {
            Some(
                serde_json::from_value::<Smtp>(smtp)
                    .map_err(|error| invalid("smtp", &error.to_string()))?,
            )
        };
        engine::set_smtp(&app, parsed).await?;
    }
    engine::reconfigure(&app).await?;
    note(
        &app,
        &actor,
        "sign.reconfigure",
        &json!({"hook_url": body.hook_url, "public_url": body.public_url}),
    )
    .await?;
    Ok(Json(status(&app).await?))
}

/// `{people}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Synced {
    pub(crate) people: usize,
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/admin/sync",
    operation_id = "sign.admin_sync",
    tag = "sign",
    summary = "Make a signing account for everyone now",
    description = "Makes the signing account of every active person who has none yet (otherwise made on their first Sign call) and \
                   answers how many people have one. People who left lose theirs within a minute either way.",
    responses((status = 200, description = "How many people have an account", body = Synced))
)]
async fn admin_sync(State(app): State<AppState>, actor: Actor) -> Result<Json<Synced>> {
    require_admin(&actor)?;
    if engine::load(&app).await?.phase != Phase::Installed {
        return Err(engine::not_installed());
    }
    let people = people::sync(&app).await?;
    Ok(Json(Synced { people }))
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/admin/certificate",
    operation_id = "sign.admin_certificate_get",
    tag = "sign",
    summary = "Show the certificate completed documents are signed with",
    description = "Shows the signing certificate: self_signed (made for this server on install) or custom (from a certificate \
                   authority), its subject, issuer, expiry and SHA-256.",
    responses((status = 200, description = "The certificate", body = Certificate))
)]
async fn admin_certificate_get(
    State(app): State<AppState>,
    actor: Actor,
) -> Result<Json<Certificate>> {
    require_admin(&actor)?;
    cert::current(&app).await?.map(Json).ok_or(Error::NotFound {
        what: "signing certificate",
    })
}

/// A PKCS#12 file and its passphrase.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CertificateBody {
    /// The .p12 or .pfx file, base64.
    pub(crate) p12_base64: String,
    pub(crate) passphrase: String,
}

async fn apply_certificate(app: &AppState) -> Result<()> {
    let state = engine::load(app).await?;
    if state.phase == Phase::Installed && state.enabled {
        engine::reconfigure(app).await?;
    }
    Ok(())
}

#[utoipa::path(
    put,
    path = "/api/v1/sign/admin/certificate",
    operation_id = "sign.admin_certificate_set",
    tag = "sign",
    summary = "Sign with a certificate from a certificate authority",
    description = "Replaces the self-signed signing certificate with a PKCS#12 file (p12_base64) and its passphrase, such as a \
                   document-signing certificate from a certificate authority, so PDF readers trust signed documents. Restarts the engine.",
    request_body = CertificateBody,
    responses((status = 200, description = "The new certificate", body = Certificate))
)]
async fn admin_certificate_set(
    State(app): State<AppState>,
    actor: Actor,
    Json(body): Json<CertificateBody>,
) -> Result<Json<Certificate>> {
    require_admin(&actor)?;
    let described = cert::replace(&app, &body.p12_base64, &body.passphrase).await?;
    apply_certificate(&app).await?;
    note(
        &app,
        &actor,
        "sign.certificate_set",
        &json!({"subject": described.subject, "sha256": described.sha256}),
    )
    .await?;
    Ok(Json(described))
}

#[utoipa::path(
    delete,
    path = "/api/v1/sign/admin/certificate",
    operation_id = "sign.admin_certificate_reset",
    tag = "sign",
    summary = "Go back to a new self-signed certificate",
    description = "Replaces the signing certificate with a new self-signed one and restarts the engine. Documents signed before \
                   keep the signature they have.",
    responses((status = 200, description = "The new certificate", body = Certificate)),
    extensions(("x-omz-destructive" = json!(true)))
)]
async fn admin_certificate_reset(
    State(app): State<AppState>,
    actor: Actor,
) -> Result<Json<Certificate>> {
    require_admin(&actor)?;
    cert::reset(&app).await?;
    apply_certificate(&app).await?;
    note(&app, &actor, "sign.certificate_reset", &json!({})).await?;
    cert::current(&app).await?.map(Json).ok_or(Error::NotFound {
        what: "signing certificate",
    })
}

#[cfg(test)]
mod tests {
    use omz_runtime::Health;

    use super::problem;
    use crate::engine::{Phase, State as Engine};

    fn engine(phase: Phase, on: Option<()>) -> Engine {
        Engine {
            phase,
            enabled: on.is_some(),
            ..Engine::default()
        }
    }

    #[test]
    fn admins_hear_what_to_fix() {
        let on = engine(Phase::Installed, Some(()));
        assert_eq!(problem(&on, Health::Ready, Some("http://h")), None);
        assert_eq!(
            problem(&engine(Phase::Absent, None), Health::Missing, None),
            None
        );
        assert_eq!(
            problem(&engine(Phase::Failed, Some(())), Health::Missing, None)
                .unwrap()
                .code,
            "sign_install_failed"
        );
        assert_eq!(
            problem(&on, Health::Stopped, Some("http://h"))
                .unwrap()
                .code,
            "sign_engine_down"
        );
        assert_eq!(
            problem(&on, Health::Ready, None).unwrap().code,
            "sign_no_webhooks"
        );
        let off = engine(Phase::Installed, None);
        assert_eq!(problem(&off, Health::Stopped, None), None, "off on purpose");
    }
}
