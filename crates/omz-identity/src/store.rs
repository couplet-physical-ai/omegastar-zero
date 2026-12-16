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

/// What a browser round trip through Keycloak is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Flow {
    /// Sign in and land on `return_to`, the app's home by default.
    Login { return_to: Option<String> },
    /// Register a passkey for `person`, then land on `return_to` or a page saying it is done.
    Register {
        person: Uuid,
        return_to: Option<String>,
    },
    /// Sign in for an app waiting on handoff `id`.
    Handoff { id: Uuid },
}

/// A browser round trip in progress: the PKCE verifier, the redirect URI it used and what it is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LoginState {
    pub(crate) verifier: String,
    pub(crate) redirect_uri: String,
    pub(crate) flow: Flow,
}

/// Remembers a browser round trip under `state` for ten minutes.
pub(crate) async fn save_login_state(pool: &PgPool, state: &str, login: &LoginState) -> Result<()> {
    sqlx::query("DELETE FROM omz.access_login_states WHERE expires_at < now()")
        .execute(pool)
        .await?;
    let (return_to, person, handoff) = match &login.flow {
        Flow::Login { return_to } => (return_to.as_deref(), None, None),
        Flow::Register { person, return_to } => (return_to.as_deref(), Some(*person), None),
        Flow::Handoff { id } => (None, None, Some(*id)),
    };
    sqlx::query(
        "INSERT INTO omz.access_login_states \
         (state, verifier, redirect_uri, return_to, person, handoff, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes')",
    )
    .bind(state)
    .bind(&login.verifier)
    .bind(&login.redirect_uri)
    .bind(return_to)
    .bind(person)
    .bind(handoff)
    .execute(pool)
    .await?;
    Ok(())
}

type LoginRow = (
    String,
    String,
    Option<String>,
    Option<Uuid>,
    Option<Uuid>,
    bool,
);

/// The round trip saved under `state` while unexpired, usable once.
pub(crate) async fn take_login_state(pool: &PgPool, state: &str) -> Result<Option<LoginState>> {
    let row: Option<LoginRow> = sqlx::query_as(
        "DELETE FROM omz.access_login_states WHERE state = $1 \
         RETURNING verifier, redirect_uri, return_to, person, handoff, expires_at > now() AS fresh",
    )
    .bind(state)
    .fetch_optional(pool)
    .await?;
    Ok(row.and_then(
        |(verifier, redirect_uri, return_to, person, handoff, fresh)| {
            let flow = match (handoff, person) {
                (Some(id), _) => Flow::Handoff { id },
                (None, Some(person)) => Flow::Register { person, return_to },
                (None, None) => Flow::Login { return_to },
            };
            fresh.then_some(LoginState {
                verifier,
                redirect_uri,
                flow,
            })
        },
    ))
}

/// A sign-in another app waits for, as returned once to its creator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewHandoff {
    pub(crate) id: Uuid,
    pub(crate) poll_token: String,
    pub(crate) expires_at: DateTime<Utc>,
}

/// Where a handoff stands for the app polling it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Claim {
    Unknown,
    Expired,
    Pending,
    Done(Uuid),
}

/// Starts a ten-minute handoff signed in with `method`. Handoffs expired for a day are forgotten.
pub(crate) async fn create_handoff(pool: &PgPool, method: &str) -> Result<NewHandoff> {
    sqlx::query("DELETE FROM omz.access_handoffs WHERE expires_at < now() - interval '1 day'")
        .execute(pool)
        .await?;
    let id = Uuid::now_v7();
    let poll_token = random_token("")?;
    let expires_at = sqlx::query_scalar(
        "INSERT INTO omz.access_handoffs (id, poll_hash, method, expires_at) \
         VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING expires_at",
    )
    .bind(id)
    .bind(hash(&poll_token))
    .bind(method)
    .fetch_one(pool)
    .await?;
    Ok(NewHandoff {
        id,
        poll_token,
        expires_at,
    })
}

/// The sign-in method of a handoff nobody has finished yet, while it is unexpired.
pub(crate) async fn open_handoff(pool: &PgPool, id: Uuid) -> Result<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT method FROM omz.access_handoffs \
         WHERE id = $1 AND person IS NULL AND expires_at > now()",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?)
}

/// Records that `person` signed in for the handoff; false when it expired or someone already did.
pub(crate) async fn finish_handoff(pool: &PgPool, id: Uuid, person: Uuid) -> Result<bool> {
    let done = sqlx::query(
        "UPDATE omz.access_handoffs SET person = $2 \
         WHERE id = $1 AND person IS NULL AND expires_at > now()",
    )
    .bind(id)
    .bind(person)
    .execute(pool)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Checks the handoff for the app holding `poll_token`; a finished handoff answers once, then is gone.
pub(crate) async fn claim_handoff(pool: &PgPool, id: Uuid, poll_token: &str) -> Result<Claim> {
    let poll_hash = hash(poll_token);
    let done: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM omz.access_handoffs \
         WHERE id = $1 AND poll_hash = $2 AND person IS NOT NULL AND expires_at > now() \
         RETURNING person",
    )
    .bind(id)
    .bind(&poll_hash)
    .fetch_optional(pool)
    .await?;
    if let Some(person) = done {
        return Ok(Claim::Done(person));
    }
    let fresh: Option<bool> = sqlx::query_scalar(
        "SELECT expires_at > now() FROM omz.access_handoffs WHERE id = $1 AND poll_hash = $2",
    )
    .bind(id)
    .bind(&poll_hash)
    .fetch_optional(pool)
    .await?;
    Ok(match fresh {
        None => Claim::Unknown,
        Some(true) => Claim::Pending,
        Some(false) => Claim::Expired,
    })
}
