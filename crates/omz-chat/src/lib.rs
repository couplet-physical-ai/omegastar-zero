//! Chat account provisioning and authenticated access to the bundled Zulip service.

mod accounts;
mod api;
mod crypto;
mod routes;
mod storage;
mod zulip;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;

pub use accounts::{ChatRole, bootstrap, deactivate, provision, set_avatar};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "chat",
        name: "Chat",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: routes::router,
        openapi: routes::openapi,
    }
}

#[cfg(test)]
mod tests;
