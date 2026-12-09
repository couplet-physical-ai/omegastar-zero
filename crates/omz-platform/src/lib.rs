//! Platform: config-defined schemas with generated tables and REST endpoints, layout, plugins and app builder metadata.

use axum::Router;
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

/// Migrations of this crate, versions 2000 to 2999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "platform",
        name: "Platform",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
