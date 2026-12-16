//! Tasks: projects, tasks, comments and labels.
//!
//! The work runs on a bundled task engine, Kaneo's API server (MIT).
//! The server starts it when the module is on, and keeps it in step every minute (see [`start`]).
//! The engine is only a back end.
//! People use the OMZ app and the `tasks.*` operations, which the MCP server and the CLI also offer.
//!
//! - Every OMZ person gets an engine account ahead of time.
//!   The server holds an engine API key for each, minted on their first call.
//!
//! - Calls run with the caller's own key, so the engine checks their rights and records them as the actor.
//!   A system account only administers.
//!
//! - People in and out are OMZ person ids.
//!   Mentions are `@[Name](person:<uuid>)` in OMZ, and the engine's own mention markup inside it.
//!
//! - The engine sends each project's task events back to the server, signed.
//!   The module turns them into notifications.
//!
//! Parts of the engine's behaviour this module relies on are described next to the code that does.
//! The engine is © the Kaneo contributors, MIT licence; this crate holds none of its code.

mod api;
mod bridge;
mod engine;
mod hooks;
mod kaneo;
mod live;
mod mention;
mod model;
mod params;
mod people;
mod spans;

use omz_core::config::Secret;
use omz_core::{AppState, ModuleSpec, Result, settings};
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

pub use engine::{side_engine, start};
pub use mention::{MENTIONS, TaskMentions};
pub use model::{Activity, Comment, Hit, Label, Link, Priority, Project, Status, Task};

/// Module id, also the prefix of its permissions.
pub const ID: &str = "tasks";

/// Migrations of this crate, versions 12000 to 12999.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Tasks",
        default_enabled: false,
        migrator: Some(&MIGRATOR),
        routes: api::routes,
        openapi: || api::ApiDoc::openapi(),
    }
}

/// An engine someone else runs, for [`adopt`].
#[derive(Debug)]
pub struct Adopted {
    /// The engine's root URL, such as `http://127.0.0.1:1337`; the API answers under `/api`.
    pub url: String,
    /// A browser origin the engine trusts.
    pub origin: String,
    /// The password of the engine's first account, which becomes the module's system account.
    /// On an engine nobody signed up to yet, the account is made with it.
    pub system_password: Secret,
    /// The engine's database, where minted keys get their rate limit lifted. Without it they keep it.
    pub database_url: Option<Secret>,
}

/// Points the module at an engine the server does not run, in place of its own.
pub async fn adopt(state: &AppState, adopted: Adopted) -> Result<()> {
    omz_services::put_secret(
        state,
        ID,
        bridge::SYSTEM_PASSWORD,
        adopted.system_password.expose(),
    )
    .await?;
    if let Some(url) = &adopted.database_url {
        omz_services::put_secret(state, ID, bridge::ENGINE_DATABASE, url.expose()).await?;
    }
    let endpoint = engine::Endpoint {
        url: adopted.url,
        origin: adopted.origin,
        managed: false,
    };
    settings::set(state.db()?.pool(), engine::ENDPOINT_SETTING, &endpoint).await?;
    bridge::forget_session();
    bridge::connect(state).await.map(drop)
}
