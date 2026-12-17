//! People: the directory of people, teams, departments and the org chart.

#[cfg(test)]
mod coverage_tests;
mod emails;
mod groups;
mod handlers;
mod invites;
#[cfg(test)]
mod live_tests;
pub mod model;
mod org;
#[cfg(test)]
mod pg_tests;
mod photo;
mod service;
mod store;
mod validation;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use model::{NewPerson, PasswordKind};
pub use service::{create_person, deactivate_person, delete_person};

/// Migrations of this crate, versions 4000 to 4999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "people",
        name: "People",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}
