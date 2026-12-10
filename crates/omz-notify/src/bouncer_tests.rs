use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::AppState;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use tokio::time::sleep;
use tower::ServiceExt;
use uuid::Uuid;

use crate::bouncer::{router, serve_at, zulip_env};
use crate::tests::{Fixture, add_person, member, next_event, open_events, unread_event};

fn basic(id: &str, key: &str) -> String {
    format!("Basic {}", STANDARD.encode(format!("{id}:{key}")))
}

async fn bounce(state: &AppState, auth: &str, request: Request<Body>) -> (StatusCode, Value) {
    let (mut parts, body) = request.into_parts();
    parts.headers.insert("authorization", auth.parse().unwrap());
    let response = router(state.clone())
        .oneshot(Request::from_parts(parts, body))
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn form(method: Method, uri: &str, body: &str) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(body.to_owned()))
        .unwrap()
}

fn notify(body: &Value) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri("/api/v1/remotes/push/notify")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

/// The credentials setup hands Zulip, as an `Authorization` header.
async fn credentials(fx: &Fixture) -> String {
    let env = zulip_env(&fx.state).await.unwrap();
    let value = |key: &str| env.iter().find(|(k, _)| *k == key).unwrap().1.clone();
    basic(
        &value("SECRETS_zulip_org_id"),
        &value("SECRETS_zulip_org_key"),
    )
}

#[tokio::test]
async fn zulip_gets_stable_settings_and_only_its_credentials_pass() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let env = zulip_env(&fx.state).await.unwrap();
    assert_eq!(env, zulip_env(&fx.state).await.unwrap());
    let value = |key: &str| env.iter().find(|(k, _)| *k == key).unwrap().1.clone();
    assert_eq!(
        value("SETTING_ZULIP_SERVICES_URL"),
        "http://host.containers.internal:7445"
    );
    assert_eq!(value("SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS"), "True");
    assert_eq!(value("no_proxy"), "host.containers.internal:7445");
    assert_eq!(value("NO_PROXY"), "host.containers.internal:7445");
    assert_eq!(
        value("SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS"),
        "False"
    );
    let (id, key) = (
        value("SECRETS_zulip_org_id"),
        value("SECRETS_zulip_org_key"),
    );
    assert_eq!(key.len(), 64);
    assert!(Uuid::parse_str(&id).is_ok());
    let register = || {
        form(
            Method::POST,
            "/api/v1/remotes/push/register",
            "token=00&token_kind=1",
        )
    };
    for wrong in [
        basic(&id, "nope"),
        basic("other", &key),
        "Bearer x".to_owned(),
        "Basic !!".to_owned(),
    ] {
        let (status, error) = bounce(&fx.state, &wrong, register()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{wrong}");
        assert_eq!(error["code"], "INVALID_ZULIP_SERVER");
    }
    let auth = basic(&id, &key);
    let (status, ok) = bounce(&fx.state, &auth, register()).await;
    assert_eq!(
        (status, ok),
        (StatusCode::OK, json!({"result": "success", "msg": ""}))
    );
    let (status, missing) = bounce(
        &fx.state,
        &auth,
        form(Method::POST, "/api/v1/remotes/push/e2ee/register", ""),
    )
    .await;
    assert_eq!(
        (status, &missing["result"]),
        (StatusCode::BAD_REQUEST, &json!("error"))
    );
    fx.drop().await;
}

#[tokio::test]
async fn zulip_uploads_nothing_and_learns_its_realms_can_push() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let auth = credentials(&fx).await;
    let status_request = form(Method::GET, "/api/v1/remotes/server/analytics/status", "");
    let (_, progress) = bounce(&fx.state, &auth, status_request).await;
    for key in [
        "last_realm_count_id",
        "last_installation_count_id",
        "last_realmauditlog_id",
    ] {
        assert_eq!(progress[key], i32::MAX, "{key}");
    }
    let realms =
        r#"[{"uuid":"6a1c0f6e-0000-4000-8000-000000000001","host":"x"},{"host":"no uuid"}]"#;
    let body = format!(
        "realms={}&version=11.6",
        utf8_percent_encode(realms, NON_ALPHANUMERIC)
    );
    let (_, analytics) = bounce(
        &fx.state,
        &auth,
        form(Method::POST, "/api/v1/remotes/server/analytics", &body),
    )
    .await;
    assert_eq!(
        analytics["realms"],
        json!({"6a1c0f6e-0000-4000-8000-000000000001": {"can_push": true, "expected_end_timestamp": null}})
    );
    fx.drop().await;
}

async fn chat_people(fx: &Fixture) -> (Uuid, Uuid) {
    let (ada, mara) = (Uuid::now_v7(), Uuid::now_v7());
    for (person, zulip_id, name) in [(ada, 10_i64, "Ada"), (mara, 11, "Mara Okafor")] {
        sqlx::query("INSERT INTO omz.chat_accounts (person_id, zulip_user_id, delivery_email, api_key_encrypted) VALUES ($1, $2, $3, '\\x00')")
            .bind(person)
            .bind(zulip_id)
            .bind(format!("{zulip_id}@example.com"))
            .execute(fx.pool())
            .await
            .unwrap();
        add_person(fx, person, name).await;
    }
    (ada, mara)
}

fn mention() -> Value {
    json!({
        "user_id": 10, "user_uuid": "u", "realm_uuid": "r",
        "apns_payload": {
            "alert": {"title": "#product > Q1 roadmap", "subtitle": "Mara Okafor mentioned you:", "body": "x"},
            "custom": {"zulip": {"user_id": 10, "sender_id": 11, "sender_email": "11@example.com", "recipient_type": "stream",
                "stream": "product", "stream_id": 12, "topic": "Q1 roadmap", "message_ids": [345]}}
        },
        "gcm_payload": {"sender_full_name": "Mara Okafor", "content": "Roadmap draft is up in Docs"},
        "gcm_options": {}, "android_devices": [], "apple_devices": ["0a"]
    })
}

#[tokio::test]
async fn a_zulip_push_lands_in_the_persons_inbox() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, mara) = chat_people(&fx).await;
    let auth = credentials(&fx).await;
    let (status, answer) = bounce(&fx.state, &auth, notify(&mention())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            &answer["total_apple_devices"],
            &answer["total_android_devices"]
        ),
        (&json!(1), &json!(0))
    );
    assert_eq!(
        answer["deleted_devices"],
        json!({"android_devices": [], "apple_devices": []})
    );
    assert_eq!(
        answer["realm"],
        json!({"can_push": true, "expected_end_timestamp": null})
    );
    let (_, page) = fx.get(&member(ada), "/api/v1/notify/inbox").await;
    assert_eq!(page["unread_count"], 1);
    let item = &page["items"][0];
    assert_eq!(
        (&item["kind"], &item["title"]),
        (&json!("chat.mention"), &json!("Mara Okafor"))
    );
    assert_eq!(item["url"], "/chat/channel/12/topic/Q1%20roadmap");
    assert_eq!(item["actor"]["id"], json!(mara));
    assert_eq!(item["data"], json!({"message_id": 345, "sender_id": 11}));
    let mut stranger = mention();
    stranger["user_id"] = json!(99);
    assert_eq!(
        bounce(&fx.state, &auth, notify(&stranger)).await.0,
        StatusCode::OK
    );
    let garbled = json!({"user_id": 10, "apns_payload": {"alert": "?"}});
    assert_eq!(
        bounce(&fx.state, &auth, notify(&garbled)).await.0,
        StatusCode::OK
    );
    let (_, still) = fx.get(&member(ada), "/api/v1/notify/inbox").await;
    assert_eq!(still["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        fx.get(&member(mara), "/api/v1/notify/inbox").await.1["unread_count"],
        0
    );
    fx.drop().await;
}

fn removal(ids: &str) -> Value {
    json!({"user_id": 10, "apns_payload": {"custom": {"zulip": {"event": "remove", "zulip_message_ids": ids}}}})
}

#[tokio::test]
async fn messages_read_elsewhere_clear_their_notifications() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, _) = chat_people(&fx).await;
    let auth = credentials(&fx).await;
    bounce(&fx.state, &auth, notify(&mention())).await;
    let mut events = open_events(&fx, &member(ada)).await;
    assert_eq!(next_event(&mut events).await, unread_event(1));
    bounce(&fx.state, &auth, notify(&removal("1,2"))).await;
    assert_eq!(
        fx.get(&member(ada), "/api/v1/notify/inbox").await.1["unread_count"],
        1
    );
    bounce(&fx.state, &auth, notify(&removal("345"))).await;
    assert_eq!(next_event(&mut events).await, unread_event(0));
    fx.drop().await;
}

#[tokio::test]
async fn the_bouncer_answers_zulip_on_its_address() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let free = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr: SocketAddr = free.local_addr().unwrap();
    drop(free);
    let server = tokio::spawn(serve_at(fx.state.clone(), addr));
    let auth = credentials(&fx).await;
    let url = format!("http://{addr}/api/v1/remotes/server/register");
    let mut answer = None;
    for _ in 0..50 {
        let sent = reqwest::Client::new()
            .post(&url)
            .header("authorization", &auth)
            .form(&[("hostname", "chat.example.com")])
            .send()
            .await;
        if let Ok(response) = sent {
            answer = Some(response.status());
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(answer, Some(StatusCode::OK));
    server.abort();
    fx.drop().await;
}
