//! MCP: the Model Context Protocol server at `/mcp` that exposes every API operation as a tool.
//! Tools come from the merged `OpenAPI` description and run in-process through the server's router,
//! as the caller, with the caller's own credentials.

pub mod ops;
mod server;

use std::sync::Arc;

use axum::Router;
use axum::extract::Request;
use axum::middleware::{Next, from_fn};
use axum::response::{IntoResponse, Response};
use omz_core::{Actor, AppState, Error, ModuleSpec};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use tracing::debug;
use utoipa::openapi::{Info, OpenApi, Paths};

use crate::server::{Cache, Mcp};

/// The module id, also the prefix of its permissions.
pub const ID: &str = "mcp";

const PLATFORM: &str = "platform";

/// The module entry. Its routes are empty on purpose: the server mounts [`routes`] itself,
/// since the tools dispatch through the rest of the server's routes.
pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "MCP",
        default_enabled: true,
        migrator: None,
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}

/// The API description served at `/api/openapi.json`: the operations of every enabled module,
/// plus the generated config APIs while the platform module is enabled and the database is up,
/// plus the operations of every enabled service module.
pub async fn openapi(state: &AppState) -> OpenApi {
    let mut merged = OpenApi::new(
        Info::new("Omegastar Zero", env!("CARGO_PKG_VERSION")),
        Paths::new(),
    );
    for module in state.modules() {
        if module.state().is_enabled() {
            merged.merge((module.spec().openapi)());
        }
    }
    if state
        .module(PLATFORM)
        .is_some_and(|m| m.state().is_enabled())
    {
        match omz_platform::dynamic_openapi(state).await {
            Ok(dynamic) => merged.merge(dynamic),
            Err(error) => debug!(%error, "config APIs left out of the API description"),
        }
    }
    merged.merge(omz_services::openapi(state).await);
    merged
}

/// `/mcp`, streamable HTTP in stateless JSON mode. `api` is the server's router with its auth layer;
/// every tool call runs through it with the caller's `Authorization` and `Cookie` headers.
pub fn routes(state: AppState, api: Router) -> Router {
    let config = StreamableHttpServerConfig::default()
        .disable_allowed_hosts()
        .with_legacy_session_mode(false)
        .with_json_response(true);
    let cache = Cache::default();
    let factory = move || Ok(Mcp::new(state.clone(), api.clone(), Arc::clone(&cache)));
    let service =
        StreamableHttpService::new(factory, Arc::new(LocalSessionManager::default()), config);
    Router::new()
        .route_service("/mcp", service)
        .route_layer(from_fn(require_caller))
}

async fn require_caller(actor: Actor, request: Request, next: Next) -> Response {
    if actor == Actor::Anonymous {
        Error::Unauthorized.into_response()
    } else {
        next.run(request).await
    }
}
