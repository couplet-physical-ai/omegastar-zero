//! Meetings: video calls on the bundled Jitsi Meet at `meet.<domain>`.
//! The service is core but needs a domain: it is off until one is set, the domain flow turns it on,
//! and removing the domain turns it off. Signed-in people join with a room token the daemon signs for them.

mod error;
mod firewall;
mod handlers;
mod live;
pub mod model;
mod pod;
mod secrets;
mod service;
mod store;
#[cfg(test)]
mod tests;
pub mod token;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use error::MeetError;
pub use service::Meet;

/// The module id, the service id in the domain flow and the permission prefix.
pub const ID: &str = "meet";

/// Migrations of this crate, versions 14000 to 14999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Meetings",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}
