//! Service modules, written in any language, run next to the server and join it as first-class modules.
//! Each one is an image on K3s or a single binary under systemd, described by `omz-module.json`.
//! The server gives it a port, a schema, secrets, an account and permissions.
//! Its API and UI go through the server's proxy with a signed `X-Omz-Actor` token,
//! and its operations join `/api/openapi.json`.

mod backup;
mod catalog;
mod crypto;
mod database;
pub mod engines;
mod events;
mod http;
mod install;
pub mod manifest;
mod openapi;
#[cfg(test)]
mod pg_tests;
mod proxy;
mod runtime;
mod store;
mod token;

use std::time::Duration;

use tokio::time::{Instant, sleep};

use axum::Router;
use axum::routing::{any, delete, get, post, put};
use omz_core::{AppState, ModuleSpec, ModuleState, Result};
use serde::Serialize;
use sqlx::migrate::Migrator;
use tracing::debug;
use utoipa::OpenApi as _;
use utoipa::openapi::OpenApi;

pub use backup::Backup;
pub use catalog::{ADDONS, Addon, CatalogEntry};
pub use database::Access;
pub use http::{Catalog, ServiceList, ServiceView};
pub use install::{InstallBody, JWKS_PATH, Purge, internal_addrs, internal_url, pod_url};
pub use manifest::{MANIFEST_FILE, Manifest};
pub use proxy::{ACTOR_HEADER, api as proxy};
pub use store::{Source, Status};
pub use store::{ensure_secret, put_secret, secret};
pub use token::{Claims, ISSUER, LIFETIME};

/// The module id of the service host, also the prefix of its permissions.
pub const ID: &str = "services";
const CHECK_EVERY: Duration = Duration::from_secs(30);
const EVENTS_EVERY: Duration = Duration::from_secs(5);

/// Migrations of this crate, versions 11000 to 11999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// Marks a request the MCP server makes for an agent, so services see `actor_type: "agent"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentCall;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        http::list,
        http::catalog,
        http::get,
        http::install,
        http::update,
        http::set_enabled,
        http::remove,
        http::secret_set,
        http::secret_unset,
        http::logs,
        backup::backups_list,
        backup::backup,
        backup::backup_delete,
        backup::restore,
    ),
    tags((name = "services", description = "Service modules: install, update, switch and remove modules that run next to the server"))
)]
struct Operations;

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Service modules",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes,
        openapi: Operations::openapi,
    }
}

fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/services", get(http::list).post(http::install))
        .route("/api/v1/services/catalog", get(http::catalog))
        .route("/api/v1/services/backups", get(backup::backups_list))
        .route(
            "/api/v1/services/{id}",
            get(http::get)
                .put(http::update)
                .patch(http::set_enabled)
                .delete(http::remove),
        )
        .route("/api/v1/services/{id}/logs", get(http::logs))
        .route("/api/v1/services/{id}/backups", post(backup::backup))
        .route(
            "/api/v1/services/{id}/backups/{file}",
            delete(backup::backup_delete),
        )
        .route("/api/v1/services/{id}/restore", post(backup::restore))
        .route(
            "/api/v1/services/{id}/secrets/{name}",
            put(http::secret_set).delete(http::secret_unset),
        )
        .route(JWKS_PATH, get(http::jwks))
        .route("/modules/{id}/ui/{*rest}", any(proxy::ui))
        .with_state(state)
}

/// A service module in the server's module list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Listed {
    pub id: String,
    pub name: String,
    pub enabled: bool,
}

/// The installed service modules, for `GET /api/modules`; empty before setup or while the host is off.
pub async fn modules(state: &AppState) -> Vec<Listed> {
    let Ok(db) = state.db() else {
        return Vec::new();
    };
    match store::all(db.pool()).await {
        Ok(rows) => rows
            .into_iter()
            .map(|row| Listed {
                name: row.manifest.name.clone(),
                id: row.id,
                enabled: row.enabled,
            })
            .collect(),
        Err(error) => {
            debug!(%error, "service modules left out of the module list");
            Vec::new()
        }
    }
}

/// Whether `id` is an installed service module.
pub async fn is_service(state: &AppState, id: &str) -> bool {
    match state.db() {
        Ok(db) => store::find(db.pool(), id)
            .await
            .is_ok_and(|row| row.is_some()),
        Err(_not_ready) => false,
    }
}

/// The operations of every enabled service module, for `/api/openapi.json`.
pub async fn openapi(state: &AppState) -> OpenApi {
    let mut merged = OpenApi::default();
    let Ok(db) = state.db() else {
        return merged;
    };
    if !state.module(ID).is_some_and(|m| m.state().is_enabled()) {
        return merged;
    }
    match store::all(db.pool()).await {
        Ok(rows) => {
            for row in rows.into_iter().filter(|row| row.enabled) {
                if let Some(doc) = row.openapi.as_ref().and_then(|d| openapi::parse(&d.0).ok()) {
                    merged.merge(doc);
                }
            }
        }
        Err(error) => debug!(%error, "service operations left out of the API description"),
    }
    merged
}

/// Starts the background work.
/// Permissions of installed modules join the catalog at once, health checks run every 30 seconds
/// and events go out every 5.
pub fn start(state: &AppState) {
    tokio::spawn(watch(state.clone()));
}

#[cfg_attr(test, mutants::skip)]
async fn watch(state: AppState) {
    if let Err(error) = install::follow_catalog(&state).await {
        debug!(%error, "add-on pins not checked");
    }
    let mut checked: Option<Instant> = None;
    loop {
        let health = if checked.is_none_or(|at| at.elapsed() >= CHECK_EVERY) {
            checked = Some(Instant::now());
            Health::Check
        } else {
            Health::Skip
        };
        tick(&state, health).await;
        sleep(EVENTS_EVERY).await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Health {
    Check,
    Skip,
}

#[cfg_attr(test, mutants::skip)]
async fn tick(state: &AppState, health: Health) {
    let announced = announce(state).await;
    let checked = match health {
        Health::Check => install::check_all(state).await,
        Health::Skip => Ok(()),
    };
    let sent = events::dispatch(state).await;
    for error in [announced, checked, sent]
        .into_iter()
        .filter_map(Result::err)
    {
        debug!(%error, "service background work skipped");
    }
}

/// Puts the permissions of every installed module, and `notify:send`, in identity's catalog.
pub(crate) async fn announce(state: &AppState) -> Result<()> {
    let rows = store::all(state.db()?.pool()).await?;
    if !rows.is_empty() {
        omz_identity::announce(&install::notify_send());
    }
    for row in rows {
        omz_identity::announce(&install::module_access(&row.manifest));
    }
    Ok(())
}

/// Turns a service module on or off from `PATCH /api/modules/<id>`.
pub async fn set_state(state: &AppState, id: &str, wanted: ModuleState) -> Result<Listed> {
    let row = install::set_enabled(state, id, wanted).await?;
    Ok(Listed {
        name: row.manifest.name.clone(),
        id: row.id,
        enabled: row.enabled,
    })
}
