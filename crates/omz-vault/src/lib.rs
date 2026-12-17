//! Passwords: accounts on the bundled Vaultwarden server, helper endpoints and the `/vault` reverse proxy.
//! Vault items are encrypted and decrypted in the app; this crate never sees a secret or a master password.

mod admin;
mod api;
mod members;
mod notices;
mod proxy;

use axum::Router;
use omz_core::{AppState, ModuleSpec};
use sqlx::migrate::Migrator;

pub use admin::{bootstrap, deactivate, delete, provision};

/// Migrations of this crate, versions 6000 to 6999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "passwords",
        name: "Passwords",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi: api::openapi,
    }
}

fn routes(state: AppState) -> Router {
    api::routes().merge(proxy::routes()).with_state(state)
}
