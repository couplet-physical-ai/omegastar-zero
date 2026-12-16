//! Proxmox: live and historical monitoring of Proxmox VE clusters and hosts.
//!
//! Everything comes from each host's own API at `https://<host>:8006/api2/json`, read with a read-only token.
//! The daemon polls every enrolled cluster every few seconds and keeps the latest state in memory.
//! It streams the changes to open screens and runs the alert rules over every poll.
//! History is read from the hosts' own round-robin databases when asked.
//! There is no agent on the hosts and no time-series store here.
//!
//! A host joins with one command run as root on any of its nodes. The script makes the
//! `OMZMonitor` role, the `omz@pve` user and its `omz@pve!omz` token, and sends them back with the node's
//! certificate fingerprint. The daemon pins that fingerprint, so self-signed node certificates work.

mod admin;
mod alerts;
mod api;
mod collect;
mod crypto;
mod enroll;
mod error;
mod history;
mod hosts;
mod live;
mod logs;
pub mod model;
mod poller;
mod pve;
mod store;

#[cfg(test)]
mod coverage_tests;
#[cfg(test)]
mod tests;

use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use error::ProxmoxError;
pub use poller::start;

/// The module id and the prefix of its permissions.
pub const ID: &str = "proxmox";

/// Migrations of this crate, versions 15000 to 15999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Proxmox",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes: api::routes,
        openapi: || api::ApiDoc::openapi(),
    }
}
