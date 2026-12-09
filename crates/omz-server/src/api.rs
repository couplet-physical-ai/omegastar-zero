use axum::Json;
use axum::extract::{Path, State};
use omz_core::actor::ADMIN;
use omz_core::module::{self, Module};
use omz_core::{Actor, AppState, Error, Mode, Page, Result};
use serde::{Deserialize, Serialize};
use utoipa::openapi::OpenApi;

#[derive(Debug, Serialize)]
pub(crate) struct Health {
    ok: bool,
    version: &'static str,
    mode: Mode,
}

pub(crate) async fn healthz(State(state): State<AppState>) -> Json<Health> {
    Json(Health {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        mode: state.mode(),
    })
}

#[derive(Debug, Serialize)]
pub(crate) struct ModuleView {
    id: &'static str,
    name: &'static str,
    enabled: bool,
}

impl From<&Module> for ModuleView {
    fn from(module: &Module) -> Self {
        Self {
            id: module.spec().id,
            name: module.spec().name,
            enabled: module.state().is_enabled(),
        }
    }
}

pub(crate) async fn list_modules(State(state): State<AppState>) -> Json<Page<ModuleView>> {
    Json(Page {
        items: state.modules().iter().map(ModuleView::from).collect(),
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
