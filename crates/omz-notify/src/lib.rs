//! Notifications: a per-person inbox, live server-sent events and Apple push delivery.
//!
//! Other modules call [`send`].
//! It writes the inbox row, tells the person's open apps over `/api/v1/notify/events`,
//! and pushes to their phones through APNs (HTTP/2, ES256 provider token).
//! Preferences and quiet hours can hold a push back; the inbox row is always written.
//! A failed push never fails the caller.
//!
//! # Chat notifications: the daemon is Zulip's push bouncer
//!
//! Zulip knows when a message deserves a push.
//! It pushes direct messages, mentions and replies in followed topics,
//! but only while the person is away by Zulip's own presence and idle rules,
//! has not read the message yet, and allows it in their Zulip settings.
//!
//! A self-hosted Zulip hands such pushes to a push notification bouncer through its `remotes/` API.
//! The daemon implements that API in [`bouncer`],
//! and setup points Zulip at it with `ZULIP_SERVICES_URL` and `ZULIP_SERVICE_PUSH_NOTIFICATIONS`.
//! So Zulip decides when to notify, and the daemon decides how: inbox, events, APNs and preferences.
//!
//! Zulip offers pushes only for people with a registered push token.
//! The daemon therefore registers one stand-in token per person, their id in hex,
//! as soon as they register a phone or open the live stream.
//! The bouncer maps Zulip's user id back to the person and fans out to their real devices.
//! Messages read elsewhere mark their inbox rows read.
//!
//! A daemon-held Zulip event queue per person was the other option.
//! An open queue makes Zulip count the person as online,
//! which suppresses exactly the pushes it should send.

mod apns;
pub mod bouncer;
mod chat;
mod crypto;
mod handlers;
mod hub;
pub mod model;
mod payload;
mod quiet;
mod send;
mod service;
mod store;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use apns::URL_SETTING as APNS_URL_SETTING;
pub use bouncer::serve as serve_bouncer;
pub use model::{Category, ChatTarget, Kind, Notification};
pub use send::{name_of, person_by_email, send};

/// Module id, also the prefix of its permissions.
pub const ID: &str = "notify";

/// Migrations of this crate, versions 10000 to 10999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Notifications",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}

#[cfg(test)]
mod bouncer_tests;
#[cfg(test)]
mod tests;
