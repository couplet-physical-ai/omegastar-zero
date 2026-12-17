//! Typed channel archive and unarchive: run as the chat owner account, which Zulip lets archive any channel.

use std::collections::BTreeMap;

use axum::extract::{Path, State};
use axum::http::{Method, StatusCode};
use omz_core::{Actor, AppState, Result, audit};
use serde_json::json;

use crate::api::{authenticated_request, upstream};
use crate::storage::owner_account;
use crate::zulip::{json_response, send_form};

const ADMIN: &str = "chat:admin";

#[utoipa::path(
    delete,
    path = "/api/v1/chat-channels/{id}",
    operation_id = "chat.channel_archive",
    tag = "chat",
    summary = "Archive a channel for everyone (chat admin); its messages are kept and chat.channel_unarchive brings it back",
    params(("id" = i64, Path, description = "Zulip channel (stream) id")),
    responses((status = 204, description = "Archived"))
)]
pub(crate) async fn archive(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<i64>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let owner = owner_account(&state).await?;
    let path = format!("/api/v1/streams/{id}");
    let request = authenticated_request(&state, &owner, Method::DELETE, &path, None).await?;
    json_response(request.send().await.map_err(upstream)?).await?;
    record(&state, &actor, "chat.channel_archive", id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/v1/chat-channels/{id}/unarchive",
    operation_id = "chat.channel_unarchive",
    tag = "chat",
    summary = "Bring an archived channel back (chat admin)",
    params(("id" = i64, Path, description = "Zulip channel (stream) id")),
    responses((status = 204, description = "Unarchived"))
)]
pub(crate) async fn unarchive(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<i64>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let owner = owner_account(&state).await?;
    let path = format!("/api/v1/streams/{id}");
    let request = authenticated_request(&state, &owner, Method::PATCH, &path, None).await?;
    let fields = BTreeMap::from([("is_archived".to_owned(), "false".to_owned())]);
    send_form(request, &fields).await?;
    record(&state, &actor, "chat.channel_unarchive", id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn record(state: &AppState, actor: &Actor, action: &str, id: i64) -> Result<()> {
    audit::record(
        state.db()?.pool(),
        actor,
        action,
        &format!("chat/channel:{id}"),
        &json!({ "stream_id": id }),
    )
    .await
    .map(drop)
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::str::FromStr;
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use axum::extract::{Path, State};
    use axum::http::header::AUTHORIZATION;
    use axum::http::{HeaderMap, Method, Request, StatusCode};
    use axum::routing::delete;
    use axum::{Form, Json, Router};
    use omz_core::auth::setup_authenticator;
    use omz_core::config::Service;
    use omz_core::{Actor, AppState, Config, Db, settings};
    use serde_json::{Value, json};
    use sqlx::postgres::{PgConnectOptions, PgPool};
    use sqlx::{AssertSqlSafe, ConnectOptions};
    use tokio::net::TcpListener;
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::routes::router;
    use crate::storage::store_owner;

    type Seen = Arc<Mutex<Vec<(String, i64, String, Vec<(String, String)>)>>>;

    fn auth(headers: &HeaderMap) -> String {
        headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    }

    async fn archive_route(
        State(seen): State<Seen>,
        Path(id): Path<i64>,
        headers: HeaderMap,
    ) -> Json<Value> {
        seen.lock()
            .unwrap()
            .push(("DELETE".to_owned(), id, auth(&headers), Vec::new()));
        Json(json!({"result": "success", "msg": ""}))
    }

    async fn update_route(
        State(seen): State<Seen>,
        Path(id): Path<i64>,
        headers: HeaderMap,
        Form(form): Form<Vec<(String, String)>>,
    ) -> Json<Value> {
        seen.lock()
            .unwrap()
            .push(("PATCH".to_owned(), id, auth(&headers), form));
        Json(json!({"result": "success", "msg": ""}))
    }

    fn user(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::now_v7(),
            email: "ada@example.com".to_owned(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    async fn call(app: &Router, actor: Actor, method: Method, uri: &str) -> StatusCode {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(actor);
        app.clone().oneshot(request).await.unwrap().status()
    }

    async fn state_with_mock(seen: &Seen) -> Option<AppState> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_chat_channels_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        let mock = Router::new()
            .route(
                "/api/v1/streams/{id}",
                delete(archive_route).patch(update_route),
            )
            .with_state(Arc::clone(seen));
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
        settings::set(
            state.db().unwrap().pool(),
            "chat.external_host",
            &"chat.example.test",
        )
        .await
        .unwrap();
        store_owner(&state, "owner@example.com", "owner-key")
            .await
            .unwrap();
        Some(state)
    }

    #[tokio::test]
    async fn admins_archive_and_unarchive_channels_as_the_owner_with_an_audit_entry() {
        let seen = Seen::default();
        let Some(state) = state_with_mock(&seen).await else {
            return;
        };
        let app = router(state.clone());
        let member = user(&["chat:read", "chat:write"]);
        let admin = user(&["chat:admin"]);

        let refused = call(&app, member, Method::DELETE, "/api/v1/chat-channels/7").await;
        assert_eq!(refused, StatusCode::FORBIDDEN);
        assert!(seen.lock().unwrap().is_empty());

        let archived = call(
            &app,
            admin.clone(),
            Method::DELETE,
            "/api/v1/chat-channels/7",
        )
        .await;
        assert_eq!(archived, StatusCode::NO_CONTENT);
        let unarchived = call(
            &app,
            admin,
            Method::POST,
            "/api/v1/chat-channels/7/unarchive",
        )
        .await;
        assert_eq!(unarchived, StatusCode::NO_CONTENT);

        let owner = "Basic b3duZXJAZXhhbXBsZS5jb206b3duZXIta2V5";
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                ("DELETE".to_owned(), 7, owner.to_owned(), Vec::new()),
                (
                    "PATCH".to_owned(),
                    7,
                    owner.to_owned(),
                    vec![("is_archived".to_owned(), "false".to_owned())]
                ),
            ]
        );
        let actions: Vec<(String, String)> = sqlx::query_as(
            "SELECT action, target FROM omz.audit_log WHERE action LIKE 'chat.channel_%' ORDER BY id",
        )
        .fetch_all(state.db().unwrap().pool())
        .await
        .unwrap();
        assert_eq!(
            actions,
            vec![
                (
                    "chat.channel_archive".to_owned(),
                    "chat/channel:7".to_owned()
                ),
                (
                    "chat.channel_unarchive".to_owned(),
                    "chat/channel:7".to_owned()
                ),
            ]
        );
    }
}
