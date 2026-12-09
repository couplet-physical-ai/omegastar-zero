//! Passwords: provisioning and reverse proxy for the bundled Vaultwarden password vault.

use axum::Router;
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

/// Migrations of this crate, versions 6000 to 6999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "passwords",
        name: "Passwords",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
