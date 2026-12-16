//! The app's layout settings. For now the sidebar: which modules sit at the top and which wait under
//! More, in what order. The server keeps one default that admins set and one override per person;
//! a person's own layout always wins, and a module it leaves out takes its place from the default.

mod handlers;
pub mod layout;
mod store;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

/// Module id; it has no permissions of its own. Everyone signed in reads and keeps their own layout,
/// and only admins change the default.
pub const ID: &str = "ui";

/// Migrations of this crate, versions 16000 to 16999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Sidebar",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}

#[cfg(test)]
mod tests;
