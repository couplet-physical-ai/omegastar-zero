//! Connections: a broker for access to outside services, with requests, grants, per-grant keys and a proxy.

use axum::Router;
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

/// Migrations of this crate, versions 5000 to 5999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "connections",
        name: "Connections",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
