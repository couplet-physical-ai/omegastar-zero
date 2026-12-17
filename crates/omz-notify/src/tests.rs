use std::env;
use std::future::ready;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::body::{Body, to_bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, Request, StatusCode, Version};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use chrono::{Timelike, Utc};
use futures_util::{Stream, StreamExt};
use omz_core::actor::{Membership, MembershipFuture};
use omz_core::auth::setup_authenticator;
use omz_core::module::{self, ModuleState};
use omz_core::{Actor, AppState, Config, Db, settings};
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool};
use sqlx::{AssertSqlSafe, ConnectOptions};
use tokio::net::TcpListener;
use tokio::time::{sleep, timeout};
use tower::ServiceExt;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use crate::apns::tests::{p8, verify};
use crate::model::{Category, Kind, Notification, Preferences};
use crate::{APNS_URL_SETTING, name_of, person_by_email, send, spec};

fn operation_ids(doc: &OpenApi) -> Vec<String> {
    doc.paths
        .paths
        .values()
        .flat_map(|path| {
            [
                path.get.as_ref(),
                path.post.as_ref(),
                path.put.as_ref(),
                path.delete.as_ref(),
            ]
        })
        .flatten()
        .filter_map(|operation| operation.operation_id.clone())
        .collect()
}

#[test]
fn every_operation_is_described_for_agents() {
    let mut ids = operation_ids(&(spec().openapi)());
    ids.sort();
    assert_eq!(
        ids,
        [
            "notify.apns_clear",
            "notify.apns_get",
            "notify.apns_set",
            "notify.device_list",
            "notify.device_register",
            "notify.device_remove",
            "notify.events",
            "notify.inbox",
            "notify.inbox_read",
            "notify.preferences_get",
            "notify.preferences_set",
            "notify.send",
            "notify.test",
        ]
    );
}

pub(crate) struct Fixture {
    pub(crate) state: AppState,
    admin: PgPool,
    name: String,
}

impl Fixture {
    /// A fresh database with this module's and chat's tables, or `None` without `OMZ_TEST_DATABASE_URL`.
    pub(crate) async fn new() -> Option<Self> {
        let base = env::var("OMZ_TEST_DATABASE_URL").ok()?;
        let admin = PgPool::connect(&base).await.unwrap();
        let name = format!("omz_notify_{}", Uuid::now_v7().simple());
        sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {name}")))
            .execute(&admin)
            .await
            .unwrap();
        let mut url = PgConnectOptions::from_str(&base).unwrap().to_url_lossy();
        url.set_path(&name);
        let state = AppState::new(
            Config::default(),
            vec![spec(), omz_chat::spec()],
            setup_authenticator,
        )
        .unwrap();
        state
            .attach_db(Db::connect(url.as_str()).await.unwrap())
            .await
            .unwrap();
        sqlx::query("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)")
            .execute(state.db().unwrap().pool())
            .await
            .unwrap();
        module::set_state(&state, "chat", ModuleState::Disabled)
            .await
            .unwrap();
        Some(Self { state, admin, name })
    }

    pub(crate) fn pool(&self) -> &PgPool {
        self.state.db().unwrap().pool()
    }

    pub(crate) async fn call(
        &self,
        actor: &Actor,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let mut request = request.body(body).unwrap();
        request.extensions_mut().insert(actor.clone());
        let response = (spec().routes)(self.state.clone())
            .oneshot(request)
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    pub(crate) async fn get(&self, actor: &Actor, uri: &str) -> (StatusCode, Value) {
        self.call(actor, Method::GET, uri, None).await
    }

    pub(crate) async fn post(&self, actor: &Actor, uri: &str, body: Value) -> (StatusCode, Value) {
        self.call(actor, Method::POST, uri, Some(body)).await
    }

    pub(crate) async fn put(&self, actor: &Actor, uri: &str, body: Value) -> (StatusCode, Value) {
        self.call(actor, Method::PUT, uri, Some(body)).await
    }

    pub(crate) async fn drop(self) {
        drop(self.state);
        sqlx::query(AssertSqlSafe(format!(
            "DROP DATABASE {} WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await
        .unwrap();
    }
}

pub(crate) fn member(id: Uuid) -> Actor {
    Actor::User {
        id,
        email: format!("{}@example.com", id.simple()),
        roles: vec!["notify:read".into(), "notify:write".into()],
    }
}

fn admin(id: Uuid) -> Actor {
    Actor::User {
        id,
        email: "ada@example.com".into(),
        roles: vec!["admin".into()],
    }
}

const DEVICES: &str = "/api/v1/notify/devices";
const INBOX: &str = "/api/v1/notify/inbox";
const READ: &str = "/api/v1/notify/inbox/read";
const PREFERENCES: &str = "/api/v1/notify/preferences";
const APNS: &str = "/api/v1/notify/apns";
const TEST: &str = "/api/v1/notify/test";

fn device(token: &str) -> Value {
    json!({"platform": "ios", "token": token, "bundle_id": "org.example.app", "environment": "sandbox", "name": "Phone"})
}

fn field<'a>(list: &'a Value, key: &str) -> Vec<&'a str> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|item| item[key].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn devices_belong_to_one_person_and_tokens_move_with_them() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, mara) = (member(Uuid::now_v7()), member(Uuid::now_v7()));
    let (status, first) = fx.post(&ada, DEVICES, device(" 00AAff ")).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(
        (&first["token"], &first["environment"], &first["platform"]),
        (&json!("00aaff"), &json!("sandbox"), &json!("ios"))
    );
    let mut renamed = device("00aaff");
    renamed["name"] = json!("  ");
    renamed["environment"] = json!("production");
    let (_, moved) = fx.post(&mara, DEVICES, renamed).await;
    assert_eq!(moved["id"], first["id"]);
    assert_eq!(moved["name"], "Phone");
    assert_eq!(moved["environment"], "production");
    let (_, ada_list) = fx.get(&ada, DEVICES).await;
    assert_eq!(ada_list, json!({"items": [], "next_cursor": null}));
    let (_, mara_list) = fx.get(&mara, DEVICES).await;
    assert_eq!(mara_list["items"][0]["id"], first["id"]);
    let path = format!("{DEVICES}/{}", first["id"].as_str().unwrap());
    let (status, _) = fx.call(&ada, Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = fx.call(&mara, Method::DELETE, &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, empty) = fx.get(&mara, DEVICES).await;
    assert_eq!(empty["items"], json!([]));
    fx.drop().await;
}

#[tokio::test]
async fn devices_need_a_hex_token_a_bundle_and_write_permission() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = Uuid::now_v7();
    let too_long = "a".repeat(201);
    for (token, bundle) in [
        ("", "b"),
        ("xyz", "b"),
        (too_long.as_str(), "b"),
        ("ab", " "),
    ] {
        let mut body = device(token);
        body["bundle_id"] = json!(bundle);
        let (status, error) = fx.post(&member(ada), DEVICES, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{token} {error}");
    }
    let (status, _) = fx
        .post(&member(ada), DEVICES, device(&"a".repeat(200)))
        .await;
    assert_eq!(status, StatusCode::OK);
    let reader = Actor::User {
        id: ada,
        email: "r@example.com".into(),
        roles: vec!["notify:read".into()],
    };
    let (status, _) = fx.post(&reader, DEVICES, device("ab")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = fx.get(&reader, DEVICES).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = fx.get(&Actor::Setup, DEVICES).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    fx.drop().await;
}

fn note(kind: Kind, title: &str) -> Notification {
    Notification::new(kind, title, "body", "/somewhere")
}

pub(crate) async fn add_person(fx: &Fixture, id: Uuid, name: &str) {
    sqlx::query("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(format!(
            "{}@example.com",
            name.to_lowercase().replace(' ', ".")
        ))
        .bind(name)
        .execute(fx.pool())
        .await
        .unwrap();
}

#[tokio::test]
async fn inbox_rows_name_the_actor_from_people() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, mara) = (Uuid::now_v7(), Uuid::now_v7());
    add_person(&fx, mara, "Mara Okafor").await;
    let plain = send(&fx.state, ada, note(Kind::DocsComment, "one"))
        .await
        .unwrap();
    assert_eq!(plain.data, json!({}));
    assert!(plain.actor.is_none());
    let with_actor = Notification {
        actor: Some(mara),
        data: json!({"request_id": "r1"}),
        ..note(Kind::ConnectionRequest, "two")
    };
    let named = send(&fx.state, ada, with_actor).await.unwrap();
    let actor = named.actor.unwrap();
    assert_eq!((actor.id, actor.name.as_str()), (mara, "Mara Okafor"));
    assert_eq!(actor.email, "mara.okafor@example.com");
    assert_eq!(named.data, json!({"request_id": "r1"}));
    assert_eq!(named.kind, "connections.request");
    let ghost = Notification {
        actor: Some(Uuid::now_v7()),
        ..note(Kind::AccessRole, "three")
    };
    assert!(send(&fx.state, ada, ghost).await.unwrap().actor.is_none());
    module::set_state(&fx.state, "notify", ModuleState::Disabled)
        .await
        .unwrap();
    assert!(
        send(&fx.state, ada, note(Kind::DocsComment, "off"))
            .await
            .is_none()
    );
    fx.drop().await;
}

#[tokio::test]
async fn the_inbox_pages_newest_first() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, mara) = (Uuid::now_v7(), Uuid::now_v7());
    for title in ["one", "two", "three"] {
        send(&fx.state, ada, note(Kind::DocsComment, title))
            .await
            .unwrap();
    }
    send(&fx.state, mara, note(Kind::DocsComment, "not ada's"))
        .await
        .unwrap();
    let (_, page) = fx.get(&member(ada), &format!("{INBOX}?limit=2")).await;
    assert_eq!(page["unread_count"], 3);
    assert_eq!(field(&page["items"], "title"), ["three", "two"]);
    assert!(page["items"][0].get("actor").is_none());
    let cursor = page["next_cursor"].as_str().unwrap();
    let (_, rest) = fx
        .get(&member(ada), &format!("{INBOX}?limit=2&cursor={cursor}"))
        .await;
    assert_eq!(field(&rest["items"], "title"), ["one"]);
    assert_eq!(rest["next_cursor"], Value::Null);
    let (_, theirs) = fx.get(&member(mara), INBOX).await;
    assert_eq!(field(&theirs["items"], "title"), ["not ada's"]);
    assert_eq!(theirs["unread_count"], 1);
    fx.drop().await;
}

#[tokio::test]
async fn marking_read_lowers_the_unread_count() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = Uuid::now_v7();
    let mut ids = Vec::new();
    for title in ["one", "two", "three"] {
        ids.push(
            send(&fx.state, ada, note(Kind::DocsComment, title))
                .await
                .unwrap()
                .id,
        );
    }
    let (status, marked) = fx
        .post(&member(ada), READ, json!({"ids": [ids[1], Uuid::now_v7()]}))
        .await;
    assert_eq!(
        (status, marked),
        (StatusCode::OK, json!({"unread_count": 2}))
    );
    let (_, unread) = fx.get(&member(ada), &format!("{INBOX}?unread=true")).await;
    assert_eq!(field(&unread["items"], "title"), ["three", "one"]);
    let (_, all) = fx.get(&member(ada), &format!("{INBOX}?unread=false")).await;
    assert_eq!(field(&all["items"], "title"), ["three", "two", "one"]);
    assert!(all["items"][1]["read_at"].is_string());
    assert!(all["items"][0]["read_at"].is_null());
    let (status, _) = fx.post(&member(ada), READ, json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, cleared) = fx
        .post(&member(ada), READ, json!({"all": true, "ids": []}))
        .await;
    assert_eq!(cleared, json!({"unread_count": 0}));
    fx.drop().await;
}

pub(crate) async fn next_event(
    stream: &mut (impl Stream<Item = Result<Bytes, axum::Error>> + Unpin),
) -> String {
    let chunk = timeout(Duration::from_secs(5), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    String::from_utf8(chunk.to_vec()).unwrap()
}

pub(crate) fn unread_event(count: i64) -> String {
    format!("event: unread\ndata: {{\"unread_count\":{count}}}\n\n")
}

pub(crate) async fn open_events(
    fx: &Fixture,
    actor: &Actor,
) -> impl Stream<Item = Result<Bytes, axum::Error>> + Unpin + use<> {
    let mut request = Request::builder()
        .uri("/api/v1/notify/events")
        .body(Body::empty())
        .unwrap();
    request.extensions_mut().insert(actor.clone());
    let response = (spec().routes)(fx.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response.into_body().into_data_stream()
}

#[tokio::test]
async fn the_event_stream_starts_with_the_count_then_carries_each_change() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = Uuid::now_v7();
    send(&fx.state, ada, note(Kind::DocsMention, "before"))
        .await
        .unwrap();
    let mut stream = open_events(&fx, &member(ada)).await;
    assert_eq!(next_event(&mut stream).await, unread_event(1));
    let item = send(&fx.state, ada, note(Kind::DocsMention, "live"))
        .await
        .unwrap();
    let event = next_event(&mut stream).await;
    let data = event.strip_prefix("event: notification\ndata: ").unwrap();
    let data: Value = serde_json::from_str(data.trim()).unwrap();
    assert_eq!(
        (&data["id"], &data["title"]),
        (&json!(item.id), &json!("live"))
    );
    assert_eq!(next_event(&mut stream).await, unread_event(2));
    fx.post(&member(ada), READ, json!({"all": true})).await;
    assert_eq!(next_event(&mut stream).await, unread_event(0));
    fx.drop().await;
}

fn everything() -> Value {
    json!({
        "chat_direct": true, "chat_mention": true, "chat_followed": true, "connections": true,
        "docs": true, "passwords": true, "access": true, "modules": true, "server": true
    })
}

#[tokio::test]
async fn preferences_default_to_everything_and_quiet_hours_are_checked() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = member(Uuid::now_v7());
    assert_eq!(fx.get(&ada, PREFERENCES).await.1, everything());
    let chosen = json!({
        "chat_direct": true, "chat_mention": false, "chat_followed": true, "connections": true,
        "docs": false, "passwords": true, "access": true, "modules": false, "server": false,
        "quiet_hours": {"start": "22:00", "end": "07:00", "tz": "Europe/Berlin"}
    });
    let (status, saved) = fx.put(&ada, PREFERENCES, chosen.clone()).await;
    assert_eq!((status, saved), (StatusCode::OK, chosen.clone()));
    assert_eq!(fx.get(&ada, PREFERENCES).await.1, chosen);
    assert_eq!(
        fx.get(&member(Uuid::now_v7()), PREFERENCES).await.1,
        everything()
    );
    let bad = json!({"quiet_hours": {"start": "22:00", "end": "07:00", "tz": "Nowhere/City"}});
    let (status, error) = fx.put(&ada, PREFERENCES, bad).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["error"]["code"], "invalid_quiet_hours");
    assert_eq!(
        error["error"]["fields"],
        json!({"quiet_hours.tz": "Use a time zone such as Europe/Berlin"})
    );
    assert_eq!(fx.get(&ada, PREFERENCES).await.1, chosen);
    fx.drop().await;
}

fn apns_setup(team: &str, key: &str, pem: Option<&str>) -> Value {
    let mut setup = json!({"team_id": team, "key_id": key, "bundle_id": "org.example.app", "environment": "sandbox"});
    if let Some(pem) = pem {
        setup["key_p8"] = json!(pem);
    }
    setup
}

#[tokio::test]
async fn apple_push_setup_is_for_admins_and_keeps_the_key_inside() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = admin(Uuid::now_v7());
    let (pem, _) = p8();
    assert_eq!(
        fx.get(&member(Uuid::now_v7()), APNS).await.0,
        StatusCode::FORBIDDEN
    );
    let empty = json!({"team_id": "", "key_id": "", "bundle_id": "", "environment": "production", "configured": false});
    assert_eq!(fx.get(&ada, APNS).await.1, empty);
    let (status, view) = fx
        .put(
            &ada,
            APNS,
            apns_setup(" TEAM123456 ", "KEY1234567", Some(&pem)),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{view}");
    let configured = json!({"team_id": "TEAM123456", "key_id": "KEY1234567", "bundle_id": "org.example.app", "environment": "sandbox", "configured": true});
    assert_eq!(view, configured);
    let stored: Value = settings::get(fx.pool(), "notify.apns")
        .await
        .unwrap()
        .unwrap();
    assert!(!stored.to_string().contains("PRIVATE KEY"));
    let (_, kept) = fx
        .put(&ada, APNS, apns_setup("TEAM123456", "KEY1234567", None))
        .await;
    assert_eq!(kept, configured);
    let (status, error) = fx.put(&ada, APNS, apns_setup("T", "K", Some("nope"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["error"]["code"], "invalid_apns_key");
    assert!(error["error"]["fields"]["key_p8"].is_string());
    for (team, key, field) in [(" ", "K", "team_id"), ("T", "", "key_id")] {
        let (status, error) = fx.put(&ada, APNS, apns_setup(team, key, None)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error["error"]["fields"][field].is_string(), "{field}");
    }
    assert_eq!(fx.get(&ada, APNS).await.1, configured);
    let audited: i64 =
        sqlx::query_scalar("SELECT count(*) FROM omz.audit_log WHERE action LIKE 'notify.apns%'")
            .fetch_one(fx.pool())
            .await
            .unwrap();
    assert_eq!(audited, 2);
    assert_eq!(
        fx.call(&ada, Method::DELETE, APNS, None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(fx.get(&ada, APNS).await.1["configured"], false);
    fx.drop().await;
}

#[derive(Debug, Clone)]
struct Pushed {
    token: String,
    headers: HeaderMap,
    body: Value,
}

type Inbox = Arc<Mutex<Vec<Pushed>>>;

async fn apple(
    State(seen): State<Inbox>,
    Path(token): Path<String>,
    version: Version,
    headers: HeaderMap,
    body: String,
) -> Response {
    if version != Version::HTTP_2 {
        return (
            StatusCode::HTTP_VERSION_NOT_SUPPORTED,
            "Apple only speaks HTTP/2",
        )
            .into_response();
    }
    let answer = match token.get(..4) {
        Some("dead") => (StatusCode::GONE, r#"{"reason":"Unregistered"}"#).into_response(),
        Some("bad0") => (StatusCode::BAD_REQUEST, r#"{"reason":"BadDeviceToken"}"#).into_response(),
        Some("cafe") => (
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"reason":"TooManyRequests"}"#,
        )
            .into_response(),
        _ => StatusCode::OK.into_response(),
    };
    let body = serde_json::from_str(&body).unwrap();
    seen.lock().unwrap().push(Pushed {
        token,
        headers,
        body,
    });
    answer
}

/// A local HTTP/2 stand-in for Apple's gateway; returns its URL and what it received.
async fn mock_apple() -> (String, Inbox) {
    let seen = Inbox::default();
    let app = Router::new()
        .route("/3/device/{token}", post(apple))
        .with_state(Arc::clone(&seen));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, seen)
}

async fn configure_apple(fx: &Fixture, url: &str) -> Vec<u8> {
    let (pem, public) = p8();
    let (status, _) = fx
        .put(
            &admin(Uuid::now_v7()),
            APNS,
            apns_setup("TEAMPUSH01", "KEYPUSH001", Some(&pem)),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    settings::set(fx.pool(), APNS_URL_SETTING, &url)
        .await
        .unwrap();
    public
}

#[tokio::test]
async fn test_pushes_report_missing_devices_and_missing_setup() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = member(Uuid::now_v7());
    let (status, nothing) = fx.post(&ada, TEST, json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(nothing["devices"], json!([]));
    let (_, page) = fx.get(&ada, INBOX).await;
    assert_eq!(page["items"][0]["id"], nothing["inbox_id"]);
    assert_eq!(page["items"][0]["kind"], "notify.test");
    fx.post(&ada, DEVICES, device("00aa")).await;
    let (_, unconfigured) = fx.post(&ada, TEST, json!({})).await;
    assert_eq!(
        field(&unconfigured["devices"], "result"),
        ["not_configured"]
    );
    assert_eq!(unconfigured["devices"][0]["name"], "Phone");
    fx.drop().await;
}

#[tokio::test]
async fn a_test_push_reaches_apple_signed_and_dead_devices_are_dropped() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let ada = member(Uuid::now_v7());
    let (url, seen) = mock_apple().await;
    for token in ["00aa", "dead01", "bad001", "cafe01"] {
        fx.post(&ada, DEVICES, device(token)).await;
    }
    let public = configure_apple(&fx, &format!("{url}/")).await;
    let (status, report) = fx.post(&ada, TEST, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(
        field(&report["devices"], "result"),
        ["sent", "removed", "removed", "failed"]
    );
    let statuses: Vec<&Value> = report["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| &d["status"])
        .collect();
    assert_eq!(
        statuses,
        [&json!(200), &json!(410), &json!(400), &json!(429)]
    );
    let reasons: Vec<&Value> = report["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| &d["reason"])
        .collect();
    assert_eq!(
        reasons,
        [
            &Value::Null,
            &json!("Unregistered"),
            &json!("BadDeviceToken"),
            &json!("TooManyRequests")
        ]
    );
    let pushed = seen.lock().unwrap().clone();
    assert_eq!(pushed.len(), 4);
    let first = &pushed[0];
    assert_eq!(first.token, "00aa");
    assert_eq!(first.headers["apns-topic"], "org.example.app");
    assert_eq!(first.headers["apns-push-type"], "alert");
    assert_eq!(first.headers["apns-priority"], "10");
    let bearer = first.headers["authorization"].to_str().unwrap();
    let (header, claims) = verify(bearer.strip_prefix("Bearer ").unwrap(), &public);
    assert_eq!(
        (&header["kid"], &claims["iss"]),
        (&json!("KEYPUSH001"), &json!("TEAMPUSH01"))
    );
    assert_eq!(first.body["omz"]["id"], report["inbox_id"]);
    assert_eq!(first.body["omz"]["kind"], "notify.test");
    assert_eq!(first.body["aps"]["badge"], 1);
    assert_eq!(first.body["aps"]["category"], "GENERIC");
    let (_, left) = fx.get(&ada, DEVICES).await;
    assert_eq!(field(&left["items"], "token"), ["00aa", "cafe01"]);
    fx.drop().await;
}

async fn pushes_after(seen: &Inbox, count: usize) -> Vec<Pushed> {
    for _ in 0..100 {
        if seen.lock().unwrap().len() >= count {
            break;
        }
        sleep(Duration::from_millis(50)).await;
    }
    sleep(Duration::from_millis(200)).await;
    seen.lock().unwrap().clone()
}

#[tokio::test]
async fn preferences_and_quiet_hours_keep_pushes_in_the_inbox() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let person = Uuid::now_v7();
    let ada = member(person);
    let (url, seen) = mock_apple().await;
    configure_apple(&fx, &url).await;
    fx.post(&ada, DEVICES, device("00bb")).await;
    fx.put(&ada, PREFERENCES, json!({"docs": false})).await;
    send(&fx.state, person, note(Kind::DocsComment, "held"))
        .await
        .unwrap();
    send(&fx.state, person, note(Kind::AccessRole, "pushed"))
        .await
        .unwrap();
    let pushed = pushes_after(&seen, 1).await;
    let titles: Vec<&Value> = pushed
        .iter()
        .map(|p| &p.body["aps"]["alert"]["title"])
        .collect();
    assert_eq!(titles, [&json!("pushed")]);
    assert_eq!(pushed[0].body["aps"]["badge"], 2);
    let hour = Utc::now().hour();
    let window = json!({"quiet_hours": {
        "start": format!("{:02}:00", (hour + 23) % 24),
        "end": format!("{:02}:00", (hour + 2) % 24),
        "tz": "UTC"
    }});
    fx.put(&ada, PREFERENCES, window).await;
    let (_, report) = fx.post(&ada, TEST, json!({})).await;
    assert_eq!(field(&report["devices"], "result"), ["sent"]);
    let before = seen.lock().unwrap().len();
    send(&fx.state, person, note(Kind::AccessRole, "quiet"))
        .await
        .unwrap();
    assert_eq!(pushes_after(&seen, before + 1).await.len(), before);
    assert_eq!(fx.get(&ada, INBOX).await.1["unread_count"], 4);
    fx.drop().await;
}

#[tokio::test]
async fn people_are_found_by_email_and_named_by_people() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let mara = Uuid::now_v7();
    add_person(&fx, mara, "Mara Okafor").await;
    assert_eq!(
        person_by_email(&fx.state, " MARA.okafor@example.com ").await,
        Some(mara)
    );
    assert_eq!(person_by_email(&fx.state, "nobody@example.com").await, None);
    assert_eq!(name_of(&fx.state, mara).await, "Mara Okafor");
    assert_eq!(name_of(&fx.state, Uuid::now_v7()).await, "Someone");
    sqlx::query("DROP TABLE omz.people")
        .execute(fx.pool())
        .await
        .unwrap();
    assert_eq!(
        person_by_email(&fx.state, "mara.okafor@example.com").await,
        None
    );
    assert_eq!(name_of(&fx.state, mara).await, "Someone");
    fx.state.set_membership(directory).unwrap();
    assert_eq!(name_of(&fx.state, mara).await, "mara@example.com");
    fx.drop().await;
}

fn directory(_state: &AppState, _person: Uuid) -> MembershipFuture<'_> {
    Box::pin(ready(Ok(Membership {
        email: "mara@example.com".into(),
        groups: Vec::new(),
    })))
}

#[tokio::test]
async fn holders_of_notify_send_reach_other_people_s_inboxes() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let (ada, mara) = (Uuid::now_v7(), Uuid::now_v7());
    let module = Actor::ApiKey {
        key_id: Uuid::now_v7(),
        owner: Uuid::now_v7(),
        scopes: vec!["notify:send".into()],
    };
    add_person(&fx, mara, "Mara Okafor").await;
    let note = json!({
        "to": [ada, mara, ada], "title": "Mara greeted you", "subtitle": "Hello module", "body": "Hello",
        "url": "/p/hello", "actor": mara, "data": {"greeting": 7}
    });
    let (status, error) = fx
        .post(&member(ada), "/api/v1/notify/send", note.clone())
        .await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::FORBIDDEN, &json!("forbidden"))
    );
    let (status, sent) = fx.post(&module, "/api/v1/notify/send", note).await;
    assert_eq!(status, StatusCode::OK);
    let people: Vec<&str> = field(&sent["items"], "person_id");
    let mut expected = vec![ada.to_string(), mara.to_string()];
    expected.sort();
    assert_eq!(people, expected);
    let (_, inbox) = fx.get(&member(ada), INBOX).await;
    let item = &inbox["items"][0];
    assert_eq!(item["kind"], "module");
    assert_eq!(item["title"], "Mara greeted you");
    assert_eq!(item["url"], "/p/hello");
    assert_eq!(item["data"]["greeting"], 7);
    assert_eq!(item["data"]["sender"], json!(module.person()));
    assert_eq!(item["subtitle"], "Hello module");
    assert_eq!(item["actor"]["name"], "Mara Okafor");
    assert_eq!(inbox["unread_count"], 1);
    for (bad, field) in [
        (json!({"to": [], "title": "t", "url": "/x"}), "to"),
        (json!({"to": [ada], "title": " ", "url": "/x"}), "title"),
        (
            json!({"to": [ada], "title": "t", "url": "https://elsewhere"}),
            "url",
        ),
    ] {
        let (status, error) = fx.post(&module, "/api/v1/notify/send", bad).await;
        assert_eq!(
            (status, &error["error"]["code"]),
            (StatusCode::BAD_REQUEST, &json!("invalid_notification")),
            "{field}"
        );
        assert!(error["error"]["fields"][field].is_string(), "{field}");
    }
    let (status, sent) = fx
        .post(
            &module,
            "/api/v1/notify/send",
            json!({"to": [mara], "title": "t", "url": "/x", "data": "plain"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, inbox) = fx.get(&member(mara), INBOX).await;
    assert_eq!(inbox["items"][0]["id"], sent["items"][0]["id"]);
    assert_eq!(inbox["items"][0]["data"]["value"], "plain");
    fx.drop().await;
}

#[test]
fn module_notifications_follow_their_own_switch() {
    let mut preferences = Preferences::default();
    assert!(preferences.allows(Kind::Module));
    preferences.modules = false;
    assert!(!preferences.allows(Kind::Module));
    assert_eq!(Kind::Module.as_str(), "module");
    assert_eq!(Kind::Module.category(), Category::Generic);
}

#[tokio::test]
async fn module_notifications_push_with_their_thread_and_their_own_switch() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let person = Uuid::now_v7();
    let ada = member(person);
    let module = Actor::ApiKey {
        key_id: Uuid::now_v7(),
        owner: Uuid::now_v7(),
        scopes: vec!["notify:send".into()],
    };
    let (url, seen) = mock_apple().await;
    configure_apple(&fx, &url).await;
    fx.post(&ada, DEVICES, device("00cc")).await;
    let note =
        |title: &str| json!({"to": [person], "title": title, "url": "/p/hello", "thread": "hello"});
    fx.post(&module, "/api/v1/notify/send", note("pushed"))
        .await;
    let pushed = pushes_after(&seen, 1).await;
    assert_eq!(pushed.len(), 1);
    assert_eq!(pushed[0].body["aps"]["thread-id"], "hello");
    assert_eq!(pushed[0].body["aps"]["category"], "GENERIC");
    assert_eq!(pushed[0].body["omz"]["kind"], "module");
    fx.put(&ada, PREFERENCES, json!({"modules": false})).await;
    fx.post(&module, "/api/v1/notify/send", note("held")).await;
    assert_eq!(pushes_after(&seen, 2).await.len(), 1);
    assert_eq!(fx.get(&ada, INBOX).await.1["unread_count"], 2);
    fx.drop().await;
}

#[tokio::test]
async fn notify_send_takes_up_to_a_hundred_people() {
    let Some(fx) = Fixture::new().await else {
        return;
    };
    let module = Actor::ApiKey {
        key_id: Uuid::now_v7(),
        owner: Uuid::now_v7(),
        scopes: vec!["notify:send".into()],
    };
    let crowd: Vec<Uuid> = (0..101).map(|_| Uuid::now_v7()).collect();
    let (status, _) = fx
        .post(
            &module,
            "/api/v1/notify/send",
            json!({"to": crowd, "title": "t", "url": "/x"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let hundred = &crowd[..100];
    let (status, sent) = fx
        .post(
            &module,
            "/api/v1/notify/send",
            json!({"to": hundred, "title": "t", "url": "/x"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{sent}");
    assert_eq!(sent["items"].as_array().map(Vec::len), Some(100));
    fx.drop().await;
}
