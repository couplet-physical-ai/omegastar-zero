use std::fmt::Debug;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result, settings};
use sqlx::query_as;
use uuid::Uuid;

use crate::crypto::{decrypt, encrypt, read_owner_key, store_owner_key};

const OWNER_EMAIL_SETTING: &str = "chat.owner_email";
const OWNER_KEY_SETTING: &str = "chat.owner_key";
const OWNER_PASSWORD_SETTING: &str = "chat.owner_password";

#[derive(Debug)]
pub(super) struct Account {
    pub(super) zulip_user_id: i64,
    pub(super) delivery_email: String,
    pub(super) api_key: String,
}

pub(super) async fn account(state: &AppState, person: Uuid) -> Result<Account> {
    find_account(state, person).await?.ok_or(Error::NotFound {
        what: "chat account",
    })
}

pub(super) async fn find_account(state: &AppState, person: Uuid) -> Result<Option<Account>> {
    let row: Option<(i64, String, Vec<u8>)> = query_as(
        "SELECT zulip_user_id, delivery_email, api_key_encrypted \
         FROM omz.chat_accounts WHERE person_id = $1",
    )
    .bind(person)
    .fetch_optional(state.db()?.pool())
    .await?;
    let Some((zulip_user_id, delivery_email, encrypted)) = row else {
        return Ok(None);
    };
    let api_key =
        String::from_utf8(decrypt(state, &encrypted).await?).map_err(encryption_error_from)?;
    Ok(Some(Account {
        zulip_user_id,
        delivery_email,
        api_key,
    }))
}

pub(super) async fn store_account(
    state: &AppState,
    person: Uuid,
    zulip_user_id: i64,
    delivery_email: &str,
    api_key: &str,
) -> Result<()> {
    let encrypted = encrypt(state, api_key.as_bytes()).await?;
    sqlx::query(
        "INSERT INTO omz.chat_accounts \
         (person_id, zulip_user_id, delivery_email, api_key_encrypted) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (person_id) DO UPDATE SET \
         zulip_user_id = EXCLUDED.zulip_user_id, delivery_email = EXCLUDED.delivery_email, \
         api_key_encrypted = EXCLUDED.api_key_encrypted, updated_at = now()",
    )
    .bind(person)
    .bind(zulip_user_id)
    .bind(delivery_email)
    .bind(encrypted)
    .execute(state.db()?.pool())
    .await?;
    Ok(())
}

pub(super) async fn delete_account(state: &AppState, person: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM omz.chat_accounts WHERE person_id = $1")
        .bind(person)
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

pub(super) async fn owner_email(state: &AppState) -> Result<Option<String>> {
    settings::get(state.db()?.pool(), OWNER_EMAIL_SETTING).await
}

pub(super) async fn store_owner(state: &AppState, email: &str, api_key: &str) -> Result<()> {
    let encrypted_key = store_owner_key(state, api_key).await?;
    settings::set(state.db()?.pool(), OWNER_EMAIL_SETTING, &email).await?;
    settings::set(state.db()?.pool(), OWNER_KEY_SETTING, &encrypted_key).await?;
    sqlx::query("DELETE FROM omz.settings WHERE key = $1")
        .bind(OWNER_PASSWORD_SETTING)
        .execute(state.db()?.pool())
        .await?;
    Ok(())
}

pub(super) async fn owner_account(state: &AppState) -> Result<Account> {
    stored_owner_account(state)
        .await?
        .ok_or_else(not_bootstrapped)
}

pub(super) async fn stored_owner_account(state: &AppState) -> Result<Option<Account>> {
    let email = settings::get::<String>(state.db()?.pool(), OWNER_EMAIL_SETTING).await?;
    let encoded = settings::get::<String>(state.db()?.pool(), OWNER_KEY_SETTING).await?;
    match (email, encoded) {
        (Some(email), Some(encoded)) => Ok(Some(Account {
            zulip_user_id: 0,
            delivery_email: email,
            api_key: read_owner_key(state, &encoded).await?,
        })),
        (None, None) => Ok(None),
        _ => Err(not_bootstrapped()),
    }
}

pub(super) async fn stored_owner_password(state: &AppState) -> Result<Option<String>> {
    let encoded = settings::get::<String>(state.db()?.pool(), OWNER_PASSWORD_SETTING).await?;
    match encoded {
        Some(value) => Ok(Some(read_owner_key(state, &value).await?)),
        None => Ok(None),
    }
}

pub(super) async fn store_owner_password(state: &AppState, password: &str) -> Result<()> {
    let encrypted = store_owner_key(state, password).await?;
    settings::set(state.db()?.pool(), OWNER_PASSWORD_SETTING, &encrypted).await
}

pub(super) async fn realm_name(state: &AppState) -> Result<Option<String>> {
    settings::get(state.db()?.pool(), "chat.realm_name").await
}

pub(super) async fn store_realm(state: &AppState, string_id: &str, name: &str) -> Result<()> {
    settings::set(state.db()?.pool(), "chat.realm", &string_id).await?;
    settings::set(state.db()?.pool(), "chat.realm_name", &name).await
}

fn encryption_error_from(source: impl Debug) -> Error {
    tracing::error!(error = ?source, "stored chat credential is invalid");
    encryption_error()
}

fn encryption_error() -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "chat_encryption_failed",
        message: "chat credential encryption failed".to_owned(),
        hint: "Check the server encryption setting and try again.",
    }
}

fn not_bootstrapped() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "chat_not_bootstrapped",
        message: "chat account service has not been bootstrapped".to_owned(),
        hint: "Run chat bootstrap, then retry.",
    }
}
