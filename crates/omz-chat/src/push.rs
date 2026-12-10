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

#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;
    use std::sync::{Arc, Mutex};

    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::http::header::AUTHORIZATION;
    use axum::routing::post;
    use axum::{Form, Json, Router};
    use omz_core::auth::setup_authenticator;
    use omz_core::config::Service;
    use omz_core::{AppState, Config, Db, settings};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    use super::{person_for_chat_user, register_push_token};
    use crate::storage::store_account;

    type Seen = Arc<Mutex<Vec<(String, Vec<(String, String)>)>>>;

    async fn token_route(
        State(seen): State<Seen>,
        headers: HeaderMap,
        Form(form): Form<Vec<(String, String)>>,
    ) -> Json<Value> {
        let auth = headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        seen.lock().unwrap().push((auth, form));
        Json(json!({"result": "success", "msg": ""}))
    }

    #[tokio::test]
    async fn the_stand_in_token_reaches_zulip_as_the_person() {
        let Ok(base) = env::var("OMZ_TEST_DATABASE_URL") else {
            return;
        };
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_chat_push_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);

        let seen = Seen::default();
        let mock = Router::new()
            .route("/api/v1/users/me/apns_device_token", post(token_route))
            .with_state(Arc::clone(&seen));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let config = Config {
            zulip: Service {
                url: Some(format!("http://{address}")),
                ..Service::default()
            },
            ..Config::default()
        };
        let state = AppState::new(config, vec![crate::spec()], setup_authenticator).unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        let pool = state.db().unwrap().pool();
        settings::set(pool, "chat.external_host", &"chat.example.test")
            .await
            .unwrap();
        let person = Uuid::now_v7();
        store_account(&state, person, 41, "ada@example.com", "zulip-key")
            .await
            .unwrap();

        register_push_token(&state, person, "00ff", "org.example.inbox")
            .await
            .unwrap();
        let expected_auth = "Basic YWRhQGV4YW1wbGUuY29tOnp1bGlwLWtleQ==";
        let expected_form = vec![
            ("appid".to_owned(), "org.example.inbox".to_owned()),
            ("token".to_owned(), "00ff".to_owned()),
        ];
        assert_eq!(
            *seen.lock().unwrap(),
            [(expected_auth.to_owned(), expected_form)]
        );
        assert!(
            register_push_token(&state, Uuid::now_v7(), "00ff", "org.example.inbox")
                .await
                .is_err()
        );
        assert_eq!(
            person_for_chat_user(&state, 41).await.unwrap(),
            Some(person)
        );
        assert_eq!(person_for_chat_user(&state, 42).await.unwrap(), None);

        drop(state);
        sqlx::query(AssertSqlSafe(format!("DROP DATABASE {name} WITH (FORCE)")))
            .execute(&admin)
            .await
            .unwrap();
    }
}
