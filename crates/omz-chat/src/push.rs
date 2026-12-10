//! What the notifications module needs from chat: Zulip hands its push decisions to the daemon's
//! push bouncer, for the people who have a push token registered in Zulip.

use std::collections::BTreeMap;

use axum::http::Method;
use omz_core::{AppState, Result};
use uuid::Uuid;

use crate::api::authenticated_request;
use crate::storage::account;
use crate::zulip::send_form;

/// Registers `token` with Zulip as an Apple push token of `person`'s chat account.
/// Zulip then offers that person's push notifications to its push bouncer.
pub async fn register_push_token(
    state: &AppState,
    person: Uuid,
    token: &str,
    app_id: &str,
) -> Result<()> {
    let account = account(state, person).await?;
    let fields = BTreeMap::from([
        ("token".to_owned(), token.to_owned()),
        ("appid".to_owned(), app_id.to_owned()),
    ]);
    let request = authenticated_request(
        state,
        &account,
        Method::POST,
        "/api/v1/users/me/apns_device_token",
        None,
    )
    .await?;
    send_form(request, &fields).await.map(drop)
}

/// The person whose chat account has Zulip user id `zulip_user_id`.
pub async fn person_for_chat_user(state: &AppState, zulip_user_id: i64) -> Result<Option<Uuid>> {
    let person: Option<Uuid> =
        sqlx::query_scalar("SELECT person_id FROM omz.chat_accounts WHERE zulip_user_id = $1")
            .bind(zulip_user_id)
            .fetch_optional(state.db()?.pool())
            .await?;
    Ok(person)
}
