//! People: the directory of people, teams, departments and the org chart.

use axum::Router;
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

/// Migrations of this crate, versions 4000 to 4999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "people",
        name: "People",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: |_state| Router::new(),
        openapi: OpenApi::default,
    }
}
