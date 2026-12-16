//! Docs: spaces of pages with searchable `ProseMirror` content, revisions, comments and attachments.

pub mod blobs;
pub mod caller;
pub mod config;
pub mod db;
pub mod error;
mod handlers;
pub mod hub;
mod markdown;
pub mod model;
mod notices;
#[cfg(test)]
mod pg_tests;
pub mod principals;
mod store;

pub use hub::{Docs, start};

use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;
use utoipa::openapi::OpenApi as OpenApiDoc;

/// Migrations of this crate, versions 8000 to 8999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "docs",
        name: "Docs",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes,
        openapi,
    }
}

fn routes(state: AppState) -> axum::Router {
    handlers::routes(state.clone()).merge(principals::routes(state))
}

fn openapi() -> OpenApiDoc {
    let mut doc = handlers::ApiDoc::openapi();
    doc.merge(principals::Operations::openapi());
    doc
}
