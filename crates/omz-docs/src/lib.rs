//! Docs: spaces of pages with searchable `ProseMirror` content, revisions, comments and attachments.

mod handlers;
mod markdown;
pub mod model;
mod notices;
#[cfg(test)]
mod pg_tests;
mod store;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

/// Migrations of this crate, versions 8000 to 8999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "docs",
        name: "Docs",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}
