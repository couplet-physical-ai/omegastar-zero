//! Typed channel archive, unarchive and the archived list: run as the chat owner account, which Zulip lets archive any channel.

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{Method, StatusCode};
use omz_core::{Actor, AppState, Result, audit};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::ToSchema;

use crate::api::{authenticated_request, upstream};
use crate::storage::owner_account;
use crate::zulip::{json_response, send_form};

const ADMIN: &str = "chat:admin";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct ArchivedChannel {
    pub stream_id: i64,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub invite_only: bool,
}

#[derive(Debug, Deserialize)]
struct ListedChannel {
    #[serde(flatten)]
    channel: ArchivedChannel,
    #[serde(default)]
    is_archived: bool,
}

#[derive(Debug, Deserialize)]
struct ListedChannels {
    streams: Vec<ListedChannel>,
}

#[utoipa::path(
    get,
    path = "/api/v1/chat-channels/archived",
    operation_id = "chat.channels_archived",
    tag = "chat",
    summary = "List archived channels, public and private (chat admin); chat.channel_unarchive brings one back",
    responses((status = 200, description = "Archived channels, by name", body = [ArchivedChannel]))
)]
pub(crate) async fn archived(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Vec<ArchivedChannel>>> {
    actor.require(ADMIN)?;
    let owner = owner_account(&state).await?;
    let query = Some("include_all=true&exclude_archived=false");
    let request =
        authenticated_request(&state, &owner, Method::GET, "/api/v1/streams", query).await?;
    let (_, body) = json_response(request.send().await.map_err(upstream)?).await?;
    let listed: ListedChannels = serde_json::from_value(body)?;
    let mut channels: Vec<ArchivedChannel> = listed
        .streams
        .into_iter()
        .filter(|listed| listed.is_archived)
        .map(|listed| listed.channel)
        .collect();
    channels.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Json(channels))
}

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
    use axum::body::to_bytes;
    use axum::extract::{Path, Query, State};
    use axum::http::header::AUTHORIZATION;
    use axum::http::{HeaderMap, Method, Request, StatusCode};
    use axum::routing::{delete, get};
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

    async fn list_route(
        State(seen): State<Seen>,
        headers: HeaderMap,
        Query(query): Query<Vec<(String, String)>>,
    ) -> Json<Value> {
        seen.lock()
            .unwrap()
            .push(("GET".to_owned(), 0, auth(&headers), query));
        Json(json!({"result": "success", "msg": "", "streams": [
            {"stream_id": 3, "name": "general", "description": "Everyone", "invite_only": false, "is_archived": false},
            {"stream_id": 9, "name": "ops", "description": "On call", "invite_only": true, "is_archived": true},
            {"stream_id": 7, "name": "launch", "description": "", "invite_only": false, "is_archived": true},
        ]}))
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
            .route("/api/v1/streams", get(list_route))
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
    async fn admins_list_only_archived_channels_by_name_as_the_owner() {
        let seen = Seen::default();
        let Some(state) = state_with_mock(&seen).await else {
            return;
        };
        let app = router(state);
        let uri = "/api/v1/chat-channels/archived";

        let member = user(&["chat:read", "chat:write"]);
        assert_eq!(
            call(&app, member, Method::GET, uri).await,
            StatusCode::FORBIDDEN
        );
        assert!(seen.lock().unwrap().is_empty());

        let mut request = Request::builder().uri(uri).body(Body::empty()).unwrap();
        request.extensions_mut().insert(user(&["chat:admin"]));
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            body,
            json!([
                {"stream_id": 7, "name": "launch", "description": "", "invite_only": false},
                {"stream_id": 9, "name": "ops", "description": "On call", "invite_only": true},
            ])
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![(
                "GET".to_owned(),
                0,
                "Basic b3duZXJAZXhhbXBsZS5jb206b3duZXIta2V5".to_owned(),
                vec![
                    ("include_all".to_owned(), "true".to_owned()),
                    ("exclude_archived".to_owned(), "false".to_owned()),
                ]
            )]
        );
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
