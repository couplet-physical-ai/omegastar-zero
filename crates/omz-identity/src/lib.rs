//! Access: sign-in, sessions, API keys and role-based access control backed by Keycloak.

mod cache;
pub mod kc;

use axum::Router;
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

/// Migrations of this crate, versions 3000 to 3999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "access",
        name: "Access",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
