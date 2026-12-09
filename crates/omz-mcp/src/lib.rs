//! MCP: the Model Context Protocol server that exposes every API as a tool.

use axum::Router;
use omz_core::ModuleSpec;
use utoipa::openapi::OpenApi;

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "mcp",
        name: "MCP",
        default_enabled: true,
        migrator: None,
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
