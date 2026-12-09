use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::header::CONTENT_TYPE;
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use omz_core::auth::setup_authenticator;
use omz_core::config::{Secret, Service};
use omz_core::{Actor, AppState, Config, Db, Error, PersonRef, Result, settings};
use serde_json::{Value, json};
use std::env;
use std::fs;
use tower::ServiceExt;
use uuid::Uuid;

use crate::routes::router;
use crate::storage::account;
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
