use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};

use axum::Json;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Form, Path, Query, State};
use axum::http::header::{
    AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HOST, LOCATION, RETRY_AFTER,
};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use omz_core::auth::setup_authenticator;
use omz_core::config::{Secret, Service};
use omz_core::{Actor, AppState, Config, Db, Error, PersonRef, Result, settings};
use serde_json::{Value, json};
use std::env;
use std::fs;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tower::ServiceExt;
use uuid::Uuid;

use crate::api::external_host;
use crate::crypto::{decode_key, server_key};
use crate::routes::router;
use crate::storage::{
    account, find_account, owner_email, realm_name, store_owner_password, stored_owner_password,
};
use crate::{ChatRole, deactivate, provision, set_avatar, spec};

#[tokio::test]
async fn shared_zulip_chat_round_trip_when_configured() {
    match run_shared_zulip_round_trip().await {
        Ok(true) => {}
        Ok(false) => panic!("the second user did not read the sent message"),
        Err(error) => panic!("shared Zulip chat round trip failed: {error:?}"),
    }
}

async fn run_shared_zulip_round_trip() -> Result<bool> {
    let (
        Ok(database_url),
        Ok(zulip_url),
        Ok(owner_email),
        Ok(owner_password),
        Ok(external_host),
        Ok(avatar_path),
    ) = (
        env::var("OMZ_TEST_DATABASE_URL"),
        env::var("OMZ_CHAT_TEST_ZULIP_URL"),
        env::var("OMZ_CHAT_TEST_OWNER_EMAIL"),
        env::var("OMZ_CHAT_TEST_OWNER_PASSWORD"),
        env::var("OMZ_CHAT_TEST_EXTERNAL_HOST"),
        env::var("OMZ_CHAT_TEST_AVATAR"),
    )
    else {
        return Ok(true);
    };
    let config = Config {
        zulip: Service {
            url: Some(zulip_url),
            admin_user: Some(owner_email),
            admin_password: Some(Secret::new(owner_password)),
        },
        ..Config::default()
    };
    let state = AppState::new(config, vec![spec()], setup_authenticator)?;
    state.attach_db(Db::connect(&database_url).await?).await?;
    settings::set(state.db()?.pool(), "chat.external_host", &external_host).await?;

    let first = live_person("first");
    let second = live_person("second");
    let result = live_round_trip(&state, &first, &second, &avatar_path).await;
    let first_cleanup = deactivate(&state, &first).await;
    let second_cleanup = deactivate(&state, &second).await;
    first_cleanup?;
    second_cleanup?;
    result
}

async fn live_round_trip(
    state: &AppState,
    first: &PersonRef,
    second: &PersonRef,
    avatar_path: &str,
) -> Result<bool> {
    crate::bootstrap(state).await?;
    crate::bootstrap(state).await?;
    provision(state, first, ChatRole::Member).await?;
    provision(state, second, ChatRole::Member).await?;
    let second_id = account(state, second.id).await?.zulip_user_id;
    let app = router(state.clone());
    let sender_actor = actor(first);
    let content = format!("Chat integration {}", Uuid::now_v7());
    let send_body = json!({
        "to": { "type": "user", "user_id": second_id },
        "content": content,
    });
    let sent = call(
        app.clone(),
        sender_actor,
        Method::POST,
        "/api/v1/chat-send",
        send_body,
    )
    .await;
    if sent.status() != StatusCode::OK {
        return Err(live_error(
            "sending a message through the chat operation failed",
        ));
    }
    let sent_value = response_json(sent).await;
    if sent_value.get("body").and_then(|body| body.get("result")) != Some(&json!("success")) {
        return Err(live_error("Zulip did not accept the chat message"));
    }

    let proxy_content = format!("Chat JSON proxy {}", Uuid::now_v7());
    let proxy_sent = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat/messages",
        json!({ "type": "direct", "to": [second_id], "content": proxy_content }),
    )
    .await;
    if proxy_sent.status() != StatusCode::OK {
        return Err(live_error("JSON chat proxy body was not accepted"));
    }

    let read = call(
        app.clone(),
        actor(second),
        Method::GET,
        "/api/v1/chat/messages?anchor=newest&num_before=100&num_after=0&narrow=%5B%5D",
        Value::Null,
    )
    .await;
    if read.status() != StatusCode::OK {
        return Err(live_error("reading messages through the chat proxy failed"));
    }
    let read_body = to_bytes(read.into_body(), 1 << 20)
        .await
        .map_err(|source| {
            tracing::error!(error = ?source, "chat integration response could not be read");
            live_error("reading the chat proxy response failed")
        })?;
    let read_value: Value = serde_json::from_slice(&read_body)?;
    let found = read_value.to_string().contains(&content);

    let avatar = fs::read(avatar_path).map_err(|source| {
        tracing::error!(error = ?source, "chat integration avatar file could not be read");
        live_error("the test avatar could not be read")
    })?;
    set_avatar(state, first.id, avatar, "image/png").await?;
    Ok(found)
}

async fn call(app: Router, actor: Actor, method: Method, uri: &str, body: Value) -> Response {
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(serde_json::to_vec(&body).unwrap())
    };
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap();
    request.extensions_mut().insert(actor);
    app.oneshot(request).await.unwrap()
}

async fn response_json(response: Response) -> Value {
    let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn live_person(suffix: &str) -> PersonRef {
    let id = Uuid::now_v7();
    PersonRef {
        id,
        email: format!("chat-live-{suffix}-{}@example.test", id.simple()),
        name: format!("Chat {suffix}"),
    }
}

fn actor(person: &PersonRef) -> Actor {
    Actor::User {
        id: person.id,
        email: person.email.clone(),
        roles: vec!["chat:read".to_owned(), "chat:write".to_owned()],
    }
}

fn live_error(message: &str) -> Error {
    Error::Domain {
        status: StatusCode::BAD_GATEWAY,
        code: "chat_live_test_failed",
        message: message.to_owned(),
        hint: "Check the shared Zulip service and its test account settings.",
    }
}

#[tokio::test]
async fn chat_server_round_trip_with_mock_zulip_when_database_configured() {
    if env::var("OMZ_CHAT_TEST_ZULIP_URL").is_ok() {
        return;
    }
    let Ok(database_url) = env::var("OMZ_TEST_DATABASE_URL") else {
        return;
    };
    if let Err(error) = run_mock_zulip_round_trip(&database_url).await {
        panic!("mock Zulip chat round trip failed: {error:?}");
    }
}

#[expect(
    clippy::cognitive_complexity,
    reason = "This single environment-gated test owns mock server and database setup and cleanup."
)]
#[expect(
    clippy::too_many_lines,
    reason = "Keeping the mock integration environment lifecycle together makes cleanup observable."
)]
async fn run_mock_zulip_round_trip(database_url: &str) -> Result<()> {
    let mock = MockZulip::default();
    let upstream = Router::new()
        .route("/api/v1/server_settings", get(mock_server_settings))
        .route("/api/v1/fetch_api_key", post(mock_fetch_api_key))
        .route("/api/v1/users", post(mock_create_user))
        .route("/api/v1/users/me", get(mock_user_me))
        .route("/api/v1/users/me/avatar", post(mock_set_avatar))
        .route("/api/v1/user_settings", post(mock_json_request))
        .route("/api/v1/fail", get(mock_zulip_error))
        .route("/api/v1/redirect", get(mock_raw_redirect))
        .route("/api/v1/booting", get(mock_booting))
        .route(
            "/api/v1/users/{user_id}",
            patch(mock_set_role).delete(mock_deactivate_user),
        )
        .route(
            "/api/v1/messages",
            get(mock_messages).post(mock_send_message),
        )
        .route("/api/v1/streams", get(mock_streams))
        .route("/api/v1/events", get(mock_events))
        .route("/user_avatars/{*path}", get(mock_media))
        .route("/user_uploads/{*path}", get(mock_media))
        .with_state(mock.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|source| {
        tracing::error!(error = ?source, "mock Zulip listener could not bind");
        live_error("mock Zulip could not bind a local port")
    })?;
    let address = listener.local_addr().map_err(|source| {
        tracing::error!(error = ?source, "mock Zulip listener has no local address");
        live_error("mock Zulip did not expose a local address")
    })?;
    tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

    let config = Config {
        zulip: Service {
            url: Some(format!("http://{address}")),
            admin_user: Some("owner@example.test".to_owned()),
            admin_password: Some(Secret::new("owner-password".to_owned())),
        },
        ..Config::default()
    };
    let state = AppState::new(config, vec![spec()], setup_authenticator)?;
    state.attach_db(Db::connect(database_url).await?).await?;
    let pool = state.db()?.pool();
    sqlx::query("DELETE FROM omz.chat_accounts")
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM omz.settings WHERE key LIKE 'chat.%'")
        .execute(pool)
        .await?;
    settings::set(pool, "chat.external_host", &"chat.example.test:7444").await?;
    let configured_host = external_host(&state).await?;
    if configured_host != "chat.example.test:7444" {
        return Err(live_error("chat.external_host was not used"));
    }
    sqlx::query("DELETE FROM omz.settings WHERE key = 'chat.external_host'")
        .execute(pool)
        .await?;
    let fallback_host = external_host(&state).await?;
    if fallback_host != address.to_string() {
        return Err(live_error(
            "chat external host did not fall back to the Zulip URL",
        ));
    }
    settings::set(pool, "chat.external_host", &"chat.example.test:7444").await?;
    store_owner_password(&state, "owner-password").await?;
    if stored_owner_password(&state).await?.as_deref() != Some("owner-password") {
        return Err(live_error(
            "the temporary chat owner password was not stored",
        ));
    }
    sqlx::query("DELETE FROM omz.settings WHERE key = 'chat.owner_password'")
        .execute(pool)
        .await?;
    let encoded_key = settings::get::<String>(pool, "chat.encryption_key")
        .await?
        .ok_or_else(|| live_error("the server encryption key was not initialized"))?;
    let stored_key = decode_key(&encoded_key)?;
    let current_key = server_key(&state).await?;
    if current_key != stored_key || current_key == [0; 32] || current_key == [1; 32] {
        return Err(live_error(
            "the server encryption key was not loaded from settings",
        ));
    }
    let first = live_person("mock-first");
    let second = live_person("mock-second");
    let result = mock_round_trip(&state, &mock, &first, &second).await;
    let first_cleanup = deactivate(&state, &first).await;
    let second_cleanup = deactivate(&state, &second).await;
    let repeated_cleanup = deactivate(&state, &first).await;
    let deactivated = mock.deactivated.lock().await.len();
    let remaining_accounts: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.chat_accounts")
        .fetch_one(pool)
        .await?;
    sqlx::query("DELETE FROM omz.settings WHERE key LIKE 'chat.%'")
        .execute(pool)
        .await?;
    first_cleanup?;
    second_cleanup?;
    repeated_cleanup?;
    if deactivated != 2 || remaining_accounts != 0 {
        return Err(live_error("chat deactivation did not remove both accounts"));
    }
    result
}

#[expect(
    clippy::cognitive_complexity,
    reason = "This end-to-end scenario verifies the chat API behavior across its routes."
)]
#[expect(
    clippy::too_many_lines,
    reason = "The route checks share one authenticated app state and mock Zulip session."
)]
async fn mock_round_trip(
    state: &AppState,
    mock: &MockZulip,
    first: &PersonRef,
    second: &PersonRef,
) -> Result<()> {
    crate::bootstrap(state).await?;
    if realm_name(state).await?.as_deref() != Some("Mock Realm") {
        return Err(live_error("the realm name was not stored during bootstrap"));
    }
    crate::bootstrap(state).await?;
    provision(state, first, ChatRole::Member).await?;
    provision(state, second, ChatRole::Member).await?;
    provision(state, first, ChatRole::Member).await?;
    let passwords = mock.generated_passwords.lock().await.clone();
    if passwords.len() != 2 || passwords[0] == passwords[1] {
        return Err(live_error(
            "new chat account passwords were not independently generated",
        ));
    }
    let roles = mock.roles.lock().await;
    if roles.len() != 2 || roles.values().any(|role| *role != 400) {
        return Err(live_error("Zulip roles were not mapped to the member role"));
    }
    if realm_name(state).await?.as_deref() != Some("Mock Realm") {
        return Err(live_error("the Zulip realm name was not stored"));
    }
    if owner_email(state).await?.as_deref() != Some("owner@example.test") {
        return Err(live_error("the service owner email was not stored"));
    }
    if settings::get::<String>(state.db()?.pool(), "chat.owner_password")
        .await?
        .is_some()
    {
        return Err(live_error("the temporary chat owner password was retained"));
    }

    let app = router(state.clone());
    let first_account = account(state, first.id).await?;
    let second_id = account(state, second.id).await?.zulip_user_id;
    let info = response_json(
        call(
            app.clone(),
            actor(first),
            Method::GET,
            "/api/v1/chat-info",
            Value::Null,
        )
        .await,
    )
    .await;
    if info.get("zulip_user_id").and_then(Value::as_i64) != Some(first_account.zulip_user_id)
        || info.get("realm_name").and_then(Value::as_str) != Some("Mock Realm")
        || info.get("email").and_then(Value::as_str) != Some(first.email.as_str())
    {
        return Err(live_error(
            "chat-info did not return the caller's chat account",
        ));
    }

    let channel_send = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat-send",
        json!({
            "to": { "type": "channel", "name": "general" },
            "topic": "Mock topic",
            "content": "channel message",
        }),
    )
    .await;
    if channel_send.status() != StatusCode::OK {
        return Err(live_error("the channel send operation failed"));
    }
    let direct_send = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat-send",
        json!({
            "to": { "type": "user", "user_id": second_id },
            "content": "direct message",
        }),
    )
    .await;
    if direct_send.status() != StatusCode::OK {
        return Err(live_error("the direct message operation failed"));
    }

    let proxy_send = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat/messages",
        json!({
            "type": "direct",
            "to": [second_id],
            "content": "JSON proxy message",
        }),
    )
    .await;
    if proxy_send.status() != StatusCode::OK {
        return Err(live_error(
            "JSON proxy body was not converted to a Zulip form",
        ));
    }
    let proxy_value = response_json(proxy_send).await;
    if proxy_value.get("result") != Some(&json!("success")) {
        return Err(live_error(
            "the raw JSON chat proxy did not return the Zulip result",
        ));
    }

    let convenience_send = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat-request",
        json!({
            "method": "POST",
            "path": "/messages",
            "body": {
                "type": "direct",
                "to": [second_id],
                "content": "MCP proxy message",
            },
        }),
    )
    .await;
    if convenience_send.status() != StatusCode::OK {
        return Err(live_error(
            "chat.request did not send an object body as a form",
        ));
    }
    let json_send = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat-request",
        json!({ "method": "POST", "path": "/user_settings", "body": "unchanged" }),
    )
    .await;
    if json_send.status() != StatusCode::OK
        || response_json(json_send)
            .await
            .get("body")
            .and_then(|body| body.get("received"))
            != Some(&json!("unchanged"))
    {
        return Err(live_error(
            "non-object chat.request bodies did not remain JSON",
        ));
    }

    let failed_request = call(
        app.clone(),
        actor(first),
        Method::POST,
        "/api/v1/chat-request",
        json!({ "method": "GET", "path": "/fail" }),
    )
    .await;
    if failed_request.status() != StatusCode::BAD_GATEWAY {
        return Err(live_error("Zulip error responses were not rejected"));
    }

    let channels = response_json(
        call(
            app.clone(),
            actor(first),
            Method::GET,
            "/api/v1/chat-channels",
            Value::Null,
        )
        .await,
    )
    .await;
    if channels
        .get("body")
        .and_then(|body| body.get("streams"))
        .is_none()
    {
        return Err(live_error("chat.channels did not return streams"));
    }
    let messages = response_json(
        call(
            app.clone(),
            actor(second),
            Method::POST,
            "/api/v1/chat-messages",
            json!({ "narrow": "[]", "anchor": "newest", "num": 10 }),
        )
        .await,
    )
    .await;
    let Some(received_messages) = messages
        .get("body")
        .and_then(|body| body.get("messages"))
        .and_then(Value::as_array)
    else {
        return Err(live_error("chat.messages did not return messages"));
    };
    for expected in [
        "channel message",
        "direct message",
        "JSON proxy message",
        "MCP proxy message",
    ] {
        if !received_messages
            .iter()
            .any(|message| message.get("content").and_then(Value::as_str) == Some(expected))
        {
            return Err(live_error(
                "chat.messages omitted a previously sent message",
            ));
        }
    }
    let raw_messages = call(
        app.clone(),
        actor(second),
        Method::GET,
        "/api/v1/chat/messages?anchor=newest&num_before=100&num_after=0&narrow=%5B%5D",
        Value::Null,
    )
    .await;
    if raw_messages.status() != StatusCode::OK {
        return Err(live_error("raw chat messages were not proxied"));
    }
    let raw_redirect = call(
        app.clone(),
        actor(first),
        Method::GET,
        "/api/v1/chat/redirect",
        Value::Null,
    )
    .await;
    if raw_redirect.status() != StatusCode::OK
        || raw_redirect
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            != Some("https://chat.example.test:7444/user_avatars/mock/avatar.png")
    {
        return Err(live_error("the raw API proxy changed a media redirect"));
    }
    let booting = call(
        app.clone(),
        actor(first),
        Method::GET,
        "/api/v1/chat/booting",
        Value::Null,
    )
    .await;
    if booting.status() != StatusCode::SERVICE_UNAVAILABLE
        || booting
            .headers()
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            != Some("5")
        || response_json(booting).await.pointer("/error/code") != Some(&json!("chat_starting"))
    {
        return Err(live_error("a starting Zulip did not answer chat_starting"));
    }
    let event = call(
        app.clone(),
        actor(first),
        Method::GET,
        "/api/v1/chat/events?foo=bar",
        Value::Null,
    )
    .await;
    if event.status() != StatusCode::OK {
        return Err(live_error("the Zulip event endpoint did not long-poll"));
    }

    set_avatar(state, first.id, b"mock png bytes".to_vec(), "image/png").await?;
    if !mock.avatar_set.load(Ordering::Relaxed) {
        return Err(live_error("the caller's avatar was not sent as multipart"));
    }
    let boundary = "chat-test-boundary";
    let multipart = format!(
        "--{boundary}\nContent-Disposition: form-data; name=\"file\"; filename=\"avatar.png\"\nContent-Type: image/png\n\nmock png bytes\n--{boundary}--\n",
    );
    let mut request = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/chat/users/me/avatar")
        .header(
            CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header(CONTENT_LENGTH, multipart.len().to_string())
        .body(Body::from(multipart))
        .unwrap();
    request.extensions_mut().insert(actor(first));
    let raw_avatar = app.clone().oneshot(request).await.unwrap();
    if raw_avatar.status() != StatusCode::OK {
        return Err(live_error(
            "multipart chat API bodies were not passed through",
        ));
    }
    let profile = response_json(
        call(
            app.clone(),
            actor(first),
            Method::POST,
            "/api/v1/chat-request",
            json!({ "method": "GET", "path": "/users/me" }),
        )
        .await,
    )
    .await;
    if profile
        .get("body")
        .and_then(|body| body.get("avatar_url"))
        .and_then(Value::as_str)
        .is_none()
    {
        return Err(live_error(
            "the avatar was not visible in the caller profile",
        ));
    }

    let avatar_media = call(
        app.clone(),
        actor(first),
        Method::GET,
        "/chat/user_avatars/mock/avatar.png",
        Value::Null,
    )
    .await;
    if avatar_media.status() != StatusCode::OK {
        return Err(live_error("the caller's avatar did not stream"));
    }
    let redirected_media = call(
        app,
        actor(first),
        Method::GET,
        "/chat/user_uploads/redirect",
        Value::Null,
    )
    .await;
    if redirected_media.status() != StatusCode::OK
        || redirected_media
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            != Some("/chat/user_uploads/renamed.png")
    {
        return Err(live_error("chat media redirect was not rewritten"));
    }
    if find_account(state, first.id).await?.is_none() {
        return Err(live_error(
            "the first provisioned chat account was not stored",
        ));
    }
    Ok(())
}

#[derive(Clone, Default)]
struct MockZulip {
    next_user_id: Arc<AtomicI64>,
    roles: Arc<Mutex<HashMap<i64, u16>>>,
    messages: Arc<Mutex<Vec<Value>>>,
    avatar_set: Arc<AtomicBool>,
    deactivated: Arc<Mutex<Vec<i64>>>,
    user_passwords: Arc<Mutex<HashMap<String, String>>>,
    generated_passwords: Arc<Mutex<Vec<String>>>,
}

fn mock_success(value: Value) -> Response {
    Json(value).into_response()
}

fn mock_rejected(status: StatusCode) -> Response {
    (
        status,
        Json(json!({ "result": "error", "msg": "mock rejected request" })),
    )
        .into_response()
}

fn mock_host_is_valid(headers: &HeaderMap) -> bool {
    headers.get(HOST).and_then(|value| value.to_str().ok()) == Some("chat.example.test:7444")
}

fn mock_has_valid_auth(headers: &HeaderMap) -> bool {
    headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("Basic "))
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "The boolean selects whether this mock endpoint requires Basic auth."
)]
fn mock_check_request(headers: &HeaderMap, auth_required: bool) -> Result<(), Response> {
    if !mock_host_is_valid(headers) {
        return Err(mock_rejected(StatusCode::BAD_REQUEST));
    }
    if auth_required && !mock_has_valid_auth(headers) {
        return Err(mock_rejected(StatusCode::UNAUTHORIZED));
    }
    Ok(())
}

async fn mock_server_settings(headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, false) {
        return response;
    }
    mock_success(json!({ "result": "success", "realm_name": "Mock Realm" }))
}

async fn mock_fetch_api_key(
    State(mock): State<MockZulip>,
    headers: HeaderMap,
    Form(fields): Form<HashMap<String, String>>,
) -> Response {
    if let Err(response) = mock_check_request(&headers, false) {
        return response;
    }
    let Some(email) = fields.get("username") else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    let expected_password = if email == "owner@example.test" {
        Some("owner-password".to_owned())
    } else {
        mock.user_passwords.lock().await.get(email).cloned()
    };
    if fields.get("password") != expected_password.as_ref() {
        return mock_rejected(StatusCode::UNAUTHORIZED);
    }
    mock_success(json!({
        "result": "success",
        "email": email,
        "api_key": format!("key-{email}"),
    }))
}

async fn mock_create_user(
    State(mock): State<MockZulip>,
    headers: HeaderMap,
    Form(fields): Form<HashMap<String, String>>,
) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    let Some(email) = fields.get("email") else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    if !fields.contains_key("full_name") {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    let Some(password) = fields.get("password") else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    if password.len() < 32 {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    mock.user_passwords
        .lock()
        .await
        .insert(email.clone(), password.clone());
    mock.generated_passwords.lock().await.push(password.clone());
    let user_id = mock.next_user_id.fetch_add(1, Ordering::Relaxed) + 1;
    mock_success(json!({ "result": "success", "user_id": user_id }))
}

async fn mock_set_role(
    State(mock): State<MockZulip>,
    Path(user_id): Path<i64>,
    headers: HeaderMap,
    Form(fields): Form<HashMap<String, String>>,
) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    let Some(role) = fields.get("role").and_then(|role| role.parse::<u16>().ok()) else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    mock.roles.lock().await.insert(user_id, role);
    mock_success(json!({ "result": "success" }))
}

async fn mock_deactivate_user(
    State(mock): State<MockZulip>,
    Path(user_id): Path<i64>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    mock.deactivated.lock().await.push(user_id);
    mock_success(json!({ "result": "success" }))
}

async fn mock_set_avatar(State(mock): State<MockZulip>, request: Request<Body>) -> Response {
    if let Err(response) = mock_check_request(request.headers(), true) {
        return response;
    }
    let content_type = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    let Ok(body) = to_bytes(request.into_body(), 1 << 20).await else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    let valid = content_type
        .as_deref()
        .is_some_and(|content_type| content_type.starts_with("multipart/form-data"))
        && body
            .windows(b"filename=\"avatar.png\"".len())
            .any(|window| window == b"filename=\"avatar.png\"")
        && body
            .windows(b"mock png bytes".len())
            .any(|window| window == b"mock png bytes");
    if !valid {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    mock.avatar_set.store(true, Ordering::Relaxed);
    mock_success(json!({ "result": "success", "avatar_url": "/user_avatars/mock/avatar.png" }))
}

async fn mock_user_me(headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    mock_success(json!({
        "result": "success",
        "email": "mock@example.test",
        "avatar_url": "/user_avatars/mock/avatar.png",
    }))
}

async fn mock_send_message(
    State(mock): State<MockZulip>,
    headers: HeaderMap,
    Form(fields): Form<HashMap<String, String>>,
) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    if fields.is_empty()
        || headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_none_or(|value| !value.starts_with("application/x-www-form-urlencoded"))
        || headers
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .is_none_or(|value| value.parse::<usize>().is_err())
    {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    mock.messages.lock().await.push(json!(fields));
    mock_success(json!({ "result": "success", "id": 1 }))
}

async fn mock_json_request(request: Request<Body>) -> Response {
    if let Err(response) = mock_check_request(request.headers(), true) {
        return response;
    }
    if request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_none_or(|value| !value.starts_with("application/json"))
    {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    let Ok(bytes) = to_bytes(request.into_body(), 1 << 20).await else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return mock_rejected(StatusCode::BAD_REQUEST);
    };
    if value != "unchanged" {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    mock_success(json!({ "result": "success", "received": value }))
}

async fn mock_messages(
    State(mock): State<MockZulip>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    if !query.contains_key("anchor") {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    let messages = mock.messages.lock().await.clone();
    mock_success(json!({ "result": "success", "messages": messages }))
}

async fn mock_raw_redirect(headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    (
        StatusCode::OK,
        [(
            LOCATION,
            "https://chat.example.test:7444/user_avatars/mock/avatar.png",
        )],
    )
        .into_response()
}

async fn mock_booting() -> Response {
    (
        StatusCode::BAD_GATEWAY,
        [(CONTENT_TYPE, "text/html")],
        "<html>502 Bad Gateway</html>",
    )
        .into_response()
}

async fn mock_zulip_error(headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    mock_success(json!({ "result": "error", "msg": "mock failure" }))
}

async fn mock_streams(headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    mock_success(json!({
        "result": "success",
        "streams": [{ "name": "general", "stream_id": 1 }],
    }))
}

async fn mock_events(headers: HeaderMap, Query(query): Query<HashMap<String, String>>) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    if query.get("foo").map(String::as_str) != Some("bar") {
        return mock_rejected(StatusCode::BAD_REQUEST);
    }
    mock_success(json!({ "result": "success", "events": [] }))
}

async fn mock_media(Path(path): Path<String>, headers: HeaderMap) -> Response {
    if let Err(response) = mock_check_request(&headers, true) {
        return response;
    }
    if path == "redirect" {
        return (
            StatusCode::OK,
            [(
                LOCATION,
                "https://chat.example.test:7444/user_uploads/renamed.png",
            )],
        )
            .into_response();
    }
    (
        StatusCode::OK,
        [(CONTENT_TYPE, "image/png")],
        Body::from(b"mock image".to_vec()),
    )
        .into_response()
}
