//! Mentions: the `@[Label](kind:id)` markup every module stores,
//! a search across the people and objects one can mention,
//! and a notify operation for text that mentions people.
//!
//! Modules that store text call [`markup::people`] (or [`markup::linked_people`] for rich text)
//! and [`active_people`] to find whom to tell. Agents and plugins use the HTTP operations
//! `mentions.search` and `mentions.notify`.
//! A module adds a kind of its own to the search with [`hooks::register`].

mod handlers;
pub mod hooks;
pub mod markup;
mod model;

use omz_core::{ModuleSpec, Result};
use sqlx::PgPool;
use utoipa::OpenApi;
use uuid::Uuid;

/// Module id; it has no permissions of its own and reads with the caller's.
pub const ID: &str = "mentions";

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: ID,
        name: "Mentions",
        default_enabled: true,
        migrator: None,
        routes: handlers::routes,
        openapi: || handlers::ApiDoc::openapi(),
    }
}

/// The active people among `ids`, in the order given.
pub async fn active_people(pool: &PgPool, ids: &[Uuid]) -> Result<Vec<Uuid>> {
    let found: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM omz.people WHERE id = ANY($1) AND active")
            .bind(ids)
            .fetch_all(pool)
            .await?;
    Ok(ids
        .iter()
        .copied()
        .filter(|id| found.contains(id))
        .collect())
}

#[cfg(test)]
mod tests;
