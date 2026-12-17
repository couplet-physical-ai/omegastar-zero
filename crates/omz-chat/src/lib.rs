//! Chat account provisioning and authenticated access to the bundled Zulip service.

mod accounts;
mod api;
mod channels;
mod crypto;
mod meetings;
mod push;
mod routes;
mod storage;
mod zulip;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;

pub use accounts::{ChatRole, bootstrap, deactivate, provision, set_avatar};
pub use meetings::{post, set_video_calls};
pub use push::{person_for_chat_user, register_push_token};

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
