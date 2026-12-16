use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::header::HOST;
use omz_core::actor::ADMIN;
use omz_core::module::{self, Module};
use omz_core::{Actor, AppState, Error, Mode, Page, Result};
use omz_services::Listed;
use serde::{Deserialize, Serialize};
use utoipa::openapi::OpenApi;

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Serialize)]
pub(crate) struct Health {
    ok: bool,
    version: &'static str,
    mode: HealthMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    services: Option<Services>,
}

/// `starting`: set up, but a bundled service does not answer yet (after a reboot, say).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HealthMode {
    Setup,
    Starting,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ServiceStatus {
    Up,
    Starting,
}

#[derive(Debug, Serialize)]
pub(crate) struct Services {
    keycloak: ServiceStatus,
    vaultwarden: ServiceStatus,
    zulip: ServiceStatus,
}

impl Services {
    fn all_up(&self) -> bool {
        [self.keycloak, self.vaultwarden, self.zulip]
            .iter()
            .all(|status| *status == ServiceStatus::Up)
    }
}

/// Whether the service answers 2xx at `path` under its configured URL; a service without a URL
/// counts as up.
async fn probe(state: &AppState, url: Option<String>, host: Option<&str>) -> ServiceStatus {
    let Some(url) = url else {
        return ServiceStatus::Up;
    };
    let mut request = state.http().get(url).timeout(PROBE_TIMEOUT);
    if let Some(host) = host {
        request = request.header(HOST, host);
    }
    if request
        .send()
        .await
        .is_ok_and(|response| response.status().is_success())
    {
        ServiceStatus::Up
    } else {
        ServiceStatus::Starting
    }
}

fn under(base: Option<&str>, path: &str) -> Option<String> {
    base.map(|base| format!("{}{path}", base.trim_end_matches('/')))
}

/// Keycloak on its health URL, the others under their configured URLs. Zulip answers 400 to a host it does not
/// know, such as a K3s Service's cluster IP, so its probe says `localhost`.
async fn services(state: &AppState) -> Services {
    let config = state.config();
    let keycloak = config
        .keycloak
        .url
        .as_ref()
        .map(|_| config.keycloak_health_url());
    let (keycloak, vaultwarden, zulip) = tokio::join!(
        probe(state, keycloak, None),
        probe(state, under(config.vault.url.as_deref(), "/alive"), None),
        probe(
            state,
            under(config.zulip.url.as_deref(), "/health"),
            Some("localhost")
        ),
    );
    Services {
        keycloak,
        vaultwarden,
        zulip,
    }
}

pub(crate) async fn healthz(State(state): State<AppState>) -> Json<Health> {
    let (mode, services) = match state.mode() {
        Mode::Setup => (HealthMode::Setup, None),
        Mode::Ready => {
            let services = services(&state).await;
            let mode = if services.all_up() {
                HealthMode::Ready
            } else {
                HealthMode::Starting
            };
            (mode, Some(services))
        }
    };
    Json(Health {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        mode,
        services,
    })
}

/// Whether a module is compiled into the server or a service module installed on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    BuiltIn,
    Service,
}

#[derive(Debug, Serialize)]
pub(crate) struct ModuleView {
    id: String,
    name: String,
    enabled: bool,
    kind: Kind,
}

impl From<&Module> for ModuleView {
    fn from(module: &Module) -> Self {
        Self {
            id: module.spec().id.to_owned(),
            name: module.spec().name.to_owned(),
            enabled: module.state().is_enabled(),
            kind: Kind::BuiltIn,
        }
    }
}

impl From<Listed> for ModuleView {
    fn from(service: Listed) -> Self {
        Self {
            id: service.id,
            name: service.name,
            enabled: service.enabled,
            kind: Kind::Service,
        }
    }
}

/// Built-in modules in their order, then the installed service modules.
pub(crate) async fn list_modules(State(state): State<AppState>) -> Json<Page<ModuleView>> {
    let mut items: Vec<ModuleView> = state.modules().iter().map(ModuleView::from).collect();
    items.extend(
        omz_services::modules(&state)
            .await
            .into_iter()
            .map(ModuleView::from),
    );
    Json(Page {
        items,
        next_cursor: None,
    })
}

#[derive(Debug, Deserialize)]
pub(crate) struct SetModule {
    enabled: bool,
}

pub(crate) async fn set_module(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<SetModule>,
) -> Result<Json<ModuleView>> {
    actor.require(ADMIN)?;
    if state.module(&id).is_none() && omz_services::is_service(&state, &id).await {
        let service = omz_services::set_state(&state, &id, body.enabled.into()).await?;
        return Ok(Json(service.into()));
    }
    module::set_state(&state, &id, body.enabled.into()).await?;
    let module = state
        .module(&id)
        .ok_or(Error::NotFound { what: "module" })?;
    Ok(Json(ModuleView::from(module)))
}

pub(crate) async fn openapi(State(state): State<AppState>) -> Json<OpenApi> {
    Json(omz_mcp::openapi(&state).await)
}

pub(crate) async fn no_route() -> Error {
    Error::NotFound { what: "route" }
}
