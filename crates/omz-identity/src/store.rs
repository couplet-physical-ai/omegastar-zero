use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use sqlx::{FromRow, PgPool};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::token::{KEY_PREFIX, SESSION_PREFIX, hash, random_token};

/// A freshly created API key. The token is shown once and only its hash is stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewKey {
    pub id: Uuid,
    pub token: String,
}

/// An API key as listed to its owner, without the token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, FromRow, ToSchema)]
pub struct KeyView {
    pub id: Uuid,
    pub name: String,
    pub scopes: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, FromRow)]
pub(crate) struct KeyRow {
    pub(crate) id: Uuid,
    pub(crate) owner: Uuid,
    pub(crate) scopes: Vec<String>,
}

/// Starts a 30-day session for the Keycloak user `user` and returns its `omz_s_…` token.
pub async fn create_session(state: &AppState, user: Uuid) -> Result<String> {
    let token = random_token(SESSION_PREFIX)?;
    sqlx::query(
        "INSERT INTO omz.access_sessions (id, token_hash, user_id, expires_at) \
         VALUES ($1, $2, $3, now() + interval '30 days')",
    )
    .bind(Uuid::now_v7())
    .bind(hash(&token))
    .bind(user)
    .execute(state.db()?.pool())
    .await?;
    Ok(token)
}

/// Creates a personal API key of `owner` limited to `scopes` and returns its `omz_k_…` token.
/// Callers check that the owner holds the scopes.
pub async fn create_api_key(
    state: &AppState,
    owner: Uuid,
    name: &str,
    scopes: &[String],
) -> Result<NewKey> {
    let id = Uuid::now_v7();
    let token = random_token(KEY_PREFIX)?;
    sqlx::query(
        "INSERT INTO omz.access_api_keys (id, token_hash, owner, name, scopes) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(hash(&token))
    .bind(owner)
    .bind(name)
    .bind(scopes)
    .execute(state.db()?.pool())
    .await?;
    Ok(NewKey { id, token })
}

pub(crate) async fn session_user(pool: &PgPool, token: &str) -> Result<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT user_id FROM omz.access_sessions WHERE token_hash = $1 AND expires_at > now()",
    )
    .bind(hash(token))
    .fetch_optional(pool)
    .await?)
}

pub(crate) async fn delete_session(pool: &PgPool, token: &str) -> Result<()> {
    sqlx::query("DELETE FROM omz.access_sessions WHERE token_hash = $1")
        .bind(hash(token))
        .execute(pool)
        .await?;
    Ok(())
}

/// The key behind `token`, marking it used at most once a minute.
pub(crate) async fn use_key(pool: &PgPool, token: &str) -> Result<Option<KeyRow>> {
    Ok(sqlx::query_as::<_, KeyRow>(
        "WITH key AS (SELECT id, owner, scopes FROM omz.access_api_keys WHERE token_hash = $1), \
         touched AS (UPDATE omz.access_api_keys SET last_used_at = now() \
           WHERE id IN (SELECT id FROM key) \
           AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')) \
         SELECT id, owner, scopes FROM key",
    )
    .bind(hash(token))
    .fetch_optional(pool)
    .await?)
}

pub(crate) async fn list_keys(pool: &PgPool, owner: Uuid) -> Result<Vec<KeyView>> {
    Ok(sqlx::query_as::<_, KeyView>(
        "SELECT id, name, scopes, created_at, last_used_at FROM omz.access_api_keys \
         WHERE owner = $1 ORDER BY id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?)
}

pub(crate) async fn key_owner(pool: &PgPool, id: Uuid) -> Result<Uuid> {
    sqlx::query_scalar("SELECT owner FROM omz.access_api_keys WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or(Error::NotFound { what: "api key" })
}

pub(crate) async fn delete_key(pool: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM omz.access_api_keys WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Revokes every API key of `owner`, as when a service module goes away, and returns how many there were.
pub async fn revoke_keys(state: &AppState, owner: Uuid) -> Result<u64> {
    Ok(
        sqlx::query("DELETE FROM omz.access_api_keys WHERE owner = $1")
            .bind(owner)
            .execute(state.db()?.pool())
            .await?
            .rows_affected(),
    )
}

/// Remembers the PKCE verifier of a browser sign-in for ten minutes.
pub(crate) async fn save_login_state(
    pool: &PgPool,
    state: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM omz.access_login_states WHERE expires_at < now()")
        .execute(pool)
        .await?;
    sqlx::query(
        "INSERT INTO omz.access_login_states (state, verifier, redirect_uri, expires_at) \
         VALUES ($1, $2, $3, now() + interval '10 minutes')",
    )
    .bind(state)
    .bind(verifier)
    .bind(redirect_uri)
    .execute(pool)
    .await?;
    Ok(())
}

/// The verifier and redirect URI of an unexpired sign-in, usable once.
pub(crate) async fn take_login_state(
    pool: &PgPool,
    state: &str,
) -> Result<Option<(String, String)>> {
    Ok(sqlx::query_as(
        "DELETE FROM omz.access_login_states WHERE state = $1 \
         RETURNING verifier, redirect_uri, expires_at > now() AS fresh",
    )
    .bind(state)
    .fetch_optional(pool)
    .await?
    .and_then(|(verifier, redirect_uri, fresh): (String, String, bool)| {
        fresh.then_some((verifier, redirect_uri))
    }))
}
