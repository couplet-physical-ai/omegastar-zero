use std::sync::atomic::{AtomicBool, Ordering};

use axum::Router;
use serde::{Deserialize, Serialize};
use sqlx::migrate::Migrator;
use utoipa::openapi::OpenApi;

use crate::{AppState, Error, Result};

/// What a crate contributes to the server. `crates/omz-server/src/modules.rs` lists every module.
#[derive(Debug, Clone, Copy)]
pub struct ModuleSpec {
    /// Stable id, also the prefix of the module's permissions (`people` gives `people:read`).
    pub id: &'static str,
    /// Name shown in the app.
    pub name: &'static str,
    pub default_enabled: bool,
    /// The crate's embedded migrations, numbered inside its own version range.
    pub migrator: Option<&'static Migrator>,
    /// Builds the module's routes. The server answers 404 on them while the module is disabled.
    pub routes: fn(AppState) -> Router,
    /// Every operation the module serves. The MCP server and the CLI generate their tools and commands from it.
    pub openapi: fn() -> OpenApi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModuleState {
    Enabled,
    Disabled,
}

impl ModuleState {
    pub fn is_enabled(self) -> bool {
        self == Self::Enabled
    }
}

impl From<bool> for ModuleState {
    fn from(enabled: bool) -> Self {
        if enabled {
            Self::Enabled
        } else {
            Self::Disabled
        }
    }
}

/// A module in the running server: its spec and whether it is enabled right now.
#[derive(Debug)]
pub struct Module {
    spec: ModuleSpec,
    enabled: AtomicBool,
}

impl Module {
    pub fn new(spec: ModuleSpec) -> Self {
        Self {
            enabled: AtomicBool::new(spec.default_enabled),
            spec,
        }
    }

    pub fn spec(&self) -> &ModuleSpec {
        &self.spec
    }

    pub fn state(&self) -> ModuleState {
        self.enabled.load(Ordering::Relaxed).into()
    }

    fn set_state(&self, state: ModuleState) {
        self.enabled.store(state.is_enabled(), Ordering::Relaxed);
    }
}

/// Gives every module without a row in `omz.modules` its default state.
/// Then loads the stored state of all modules into `state`.
pub async fn sync_states(state: &AppState) -> Result<()> {
    let db = state.db()?;
    let (ids, enabled): (Vec<&str>, Vec<bool>) = state
        .modules()
        .iter()
        .map(|module| (module.spec.id, module.spec.default_enabled))
        .unzip();
    sqlx::query(
        "INSERT INTO omz.modules (id, enabled) SELECT * FROM unnest($1::text[], $2::bool[]) \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(ids)
    .bind(enabled)
    .execute(db.pool())
    .await?;
    let rows: Vec<(String, bool)> = sqlx::query_as("SELECT id, enabled FROM omz.modules")
        .fetch_all(db.pool())
        .await?;
    for (id, enabled) in rows {
        if let Some(module) = state.module(&id) {
            module.set_state(enabled.into());
        }
    }
    Ok(())
}

/// Enables or disables module `id`, in the database and in the running server.
pub async fn set_state(state: &AppState, id: &str, new: ModuleState) -> Result<()> {
    let module = state.module(id).ok_or(Error::NotFound { what: "module" })?;
    sqlx::query(
        "INSERT INTO omz.modules (id, enabled) VALUES ($1, $2) \
         ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()",
    )
    .bind(id)
    .bind(new.is_enabled())
    .execute(state.db()?.pool())
    .await?;
    module.set_state(new);
    Ok(())
}
