//! The push bouncer API Zulip calls when it decides a person should get a push.
//! See the crate docs for why the daemon plays this part.

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::http::header::AUTHORIZATION;
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use omz_core::{AppState, Result, settings};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::time::sleep;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::hub::{self, Live};
use crate::model::{ChatTarget, Kind, Notification};
use crate::store::{self, Selection};
use crate::{crypto, send};

/// Where the bouncer listens: the podman bridge gateway, which containers reach as `host.containers.internal`.
pub const LISTEN: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 88, 0, 1)), 7445);
/// The bouncer's URL as the Zulip container sees it.
pub const URL: &str = "http://host.containers.internal:7445";
const CREDENTIALS_SETTING: &str = "notify.bouncer";
const RETRY: Duration = Duration::from_secs(15);
/// What `encodeURIComponent` leaves alone, so topic links match the app's own routes.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// The credentials Zulip presents to the bouncer, as its `zulip_org_id` and `zulip_org_key`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Credentials {
    org_id: String,
    org_key: String,
}

async fn credentials(state: &AppState) -> Result<Credentials> {
    let pool = state.db()?.pool();
    if let Some(found) = settings::get(pool, CREDENTIALS_SETTING).await? {
        return Ok(found);
    }
    let made = Credentials {
        org_id: Uuid::now_v7().to_string(),
        org_key: hex::encode(crypto::random::<32>()?),
    };
    sqlx::query(
        "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
    )
    .bind(CREDENTIALS_SETTING)
    .bind(json!(made))
    .execute(pool)
    .await?;
    Ok(settings::get(pool, CREDENTIALS_SETTING)
        .await?
        .unwrap_or(made))
}

/// Environment for the Zulip container that makes the daemon its push bouncer.
pub async fn zulip_env(state: &AppState) -> Result<Vec<(&'static str, String)>> {
    let credentials = credentials(state).await?;
    Ok(vec![
        ("SETTING_ZULIP_SERVICES_URL", URL.to_owned()),
        (
            "SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS",
            "True".to_owned(),
        ),
        (
            "SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS",
            "False".to_owned(),
        ),
        ("SECRETS_zulip_org_id", credentials.org_id),
        ("SECRETS_zulip_org_key", credentials.org_key),
    ])
}

/// Serves the bouncer on [`LISTEN`] for as long as the server runs.
/// The bridge appears only once a container runs, so binding is retried.
pub async fn serve(state: AppState) {
    loop {
        if let Some(listener) = bind().await {
            serving();
            if let Err(error) = axum::serve(listener, router(state.clone())).await {
                stopped(&error);
            }
        }
        sleep(RETRY).await;
    }
}

async fn bind() -> Option<TcpListener> {
    TcpListener::bind(LISTEN)
        .await
        .inspect_err(|error| debug!(%error, addr = %LISTEN, "container bridge not up yet"))
        .ok()
}

fn serving() {
    info!(addr = %LISTEN, "serving the chat push bouncer");
}

fn stopped(error: &io::Error) {
    warn!(%error, "the chat push bouncer stopped");
}

/// The `remotes/` routes Zulip 11 calls, behind its org id and key.
pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/remotes/server/register", post(success))
        .route(
            "/api/v1/remotes/server/analytics/status",
            get(analytics_status),
        )
        .route("/api/v1/remotes/server/analytics", post(analytics))
        .route("/api/v1/remotes/push/register", post(success))
        .route("/api/v1/remotes/push/unregister", post(success))
        .route("/api/v1/remotes/push/unregister/all", post(success))
        .route("/api/v1/remotes/push/test_notification", post(success))
        .route("/api/v1/remotes/push/notify", post(notify))
        .fallback(unsupported)
        .layer(from_fn_with_state(state.clone(), authorize))
        .with_state(state)
}

fn zulip_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"result": "error", "msg": message, "code": code})),
    )
        .into_response()
}

fn presented(request: &Request) -> Option<(String, String)> {
    let encoded = request
        .headers()
        .get(AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Basic ")?;
    let decoded = String::from_utf8(STANDARD.decode(encoded).ok()?).ok()?;
    let (id, key) = decoded.split_once(':')?;
    Some((id.to_owned(), key.to_owned()))
}

async fn authorize(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let expected = match credentials(&state).await {
        Ok(expected) => expected,
        Err(error) => return error.into_response(),
    };
    match presented(&request) {
        Some((id, key)) if id == expected.org_id && key == expected.org_key => {
            next.run(request).await
        }
        Some(_) | None => zulip_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_ZULIP_SERVER",
            "Invalid server credentials",
        ),
    }
}

async fn unsupported() -> Response {
    zulip_error(
        StatusCode::BAD_REQUEST,
        "BAD_REQUEST",
        "This push bouncer does not offer that endpoint",
    )
}

async fn success() -> Json<Value> {
    Json(json!({"result": "success", "msg": ""}))
}

/// Zulip uploads only rows newer than these ids; the bouncer keeps no statistics, so it asks for none.
async fn analytics_status() -> Json<Value> {
    Json(json!({
        "result": "success", "msg": "",
        "last_realm_count_id": i32::MAX,
        "last_installation_count_id": i32::MAX,
        "last_realmauditlog_id": i32::MAX,
    }))
}

/// Tells Zulip every realm it reports can push.
async fn analytics(Form(form): Form<Vec<(String, String)>>) -> Json<Value> {
    let realms: Vec<Value> = form
        .iter()
        .find(|(name, _)| name == "realms")
        .and_then(|(_, value)| serde_json::from_str(value).ok())
        .unwrap_or_default();
    let can_push: serde_json::Map<String, Value> = realms
        .iter()
        .filter_map(|realm| realm.get("uuid")?.as_str())
        .map(|uuid| {
            (
                uuid.to_owned(),
                json!({"can_push": true, "expected_end_timestamp": null}),
            )
        })
        .collect();
    Json(json!({"result": "success", "msg": "", "realms": can_push}))
}

#[derive(Debug, Deserialize)]
struct NotifyRequest {
    user_id: i64,
    #[serde(default)]
    apns_payload: Value,
    #[serde(default)]
    gcm_payload: Value,
    #[serde(default)]
    apple_devices: Vec<String>,
    #[serde(default)]
    android_devices: Vec<String>,
}

async fn notify(State(state): State<AppState>, Json(request): Json<NotifyRequest>) -> Response {
    let reply = Json(json!({
        "result": "success", "msg": "",
        "total_android_devices": request.android_devices.len(),
        "total_apple_devices": request.apple_devices.len(),
        "deleted_devices": {"android_devices": [], "apple_devices": []},
        "realm": {"can_push": true, "expected_end_timestamp": null},
    }));
    if let Err(error) = deliver(&state, &request).await {
        warn!(%error, zulip_user = request.user_id, "cannot deliver a chat notification");
    }
    reply.into_response()
}

async fn deliver(state: &AppState, request: &NotifyRequest) -> Result<()> {
    let parsed = parse(&request.apns_payload, &request.gcm_payload);
    if let Some(person) = omz_chat::person_for_chat_user(state, request.user_id).await? {
        dispatch(state, person, parsed).await
    } else {
        debug!(
            zulip_user = request.user_id,
            "chat notification for nobody we know"
        );
        Ok(())
    }
}

async fn dispatch(state: &AppState, person: Uuid, parsed: Parsed) -> Result<()> {
    match parsed {
        Parsed::Message(message) => notify_person(state, person, *message).await,
        Parsed::Read(ids) => read_elsewhere(state, person, ids).await,
        Parsed::Unknown => {
            debug!(%person, "chat push payload not understood");
            Ok(())
        }
    }
}

async fn notify_person(state: &AppState, person: Uuid, message: Message) -> Result<()> {
    let actor = omz_chat::person_for_chat_user(state, message.sender_id).await?;
    let notification = Notification {
        actor,
        ..message.notification
    };
    send(state, person, notification).await;
    Ok(())
}

async fn read_elsewhere(state: &AppState, person: Uuid, ids: Vec<i64>) -> Result<()> {
    let pool = state.db()?.pool();
    if store::mark_read(pool, person, &Selection::ChatMessages(ids)).await? > 0 {
        hub::publish(
            person,
            Live::Unread(store::unread_count(pool, person).await?),
        );
    }
    Ok(())
}

/// A chat message notification built from Zulip's push payloads.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Message {
    pub(crate) notification: Notification,
    pub(crate) sender_id: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Parsed {
    Message(Box<Message>),
    /// Messages read elsewhere, whose notifications should go away.
    Read(Vec<i64>),
    Unknown,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn ids(list: &str) -> Vec<i64> {
    list.split(',')
        .filter_map(|id| id.trim().parse().ok())
        .collect()
}

/// Reads Zulip's legacy APNs and FCM payloads into our notification.
pub(crate) fn parse(apns: &Value, gcm: &Value) -> Parsed {
    let Some(zulip) = apns.pointer("/custom/zulip") else {
        return Parsed::Unknown;
    };
    if text(zulip, "event") == "remove" {
        return Parsed::Read(ids(text(zulip, "zulip_message_ids")));
    }
    let (Some(sender_id), Some(message_id)) = (
        zulip.get("sender_id").and_then(Value::as_i64),
        zulip.pointer("/message_ids/0").and_then(Value::as_i64),
    ) else {
        return Parsed::Unknown;
    };
    let alert = apns.get("alert").unwrap_or(&Value::Null);
    let message = Content {
        sender: or(text(gcm, "sender_full_name"), text(alert, "title")),
        body: or(text(gcm, "content"), text(alert, "body")),
        sender_id,
    };
    let base = match text(zulip, "recipient_type") {
        "stream" => stream_message(zulip, alert, &message),
        "private" => direct_message(zulip, alert, &message),
        _ => return Parsed::Unknown,
    };
    Parsed::Message(Box::new(Message {
        notification: Notification {
            data: json!({"message_id": message_id, "sender_id": sender_id}),
            ..base
        },
        sender_id,
    }))
}

#[derive(Debug)]
struct Content<'a> {
    sender: &'a str,
    body: &'a str,
    sender_id: i64,
}

fn or<'a>(first: &'a str, fallback: &'a str) -> &'a str {
    if first.is_empty() { fallback } else { first }
}

/// Zulip's subtitle names a mention ("Mara mentioned you:"); other stream pushes are followed topics.
fn stream_message(zulip: &Value, alert: &Value, message: &Content<'_>) -> Notification {
    let stream_id = zulip
        .get("stream_id")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let topic = text(zulip, "topic");
    let mention = text(alert, "subtitle").contains(" mentioned ")
        || zulip.get("mentioned_user_group_id").is_some();
    let kind = if mention {
        Kind::ChatMention
    } else {
        Kind::ChatFollowed
    };
    let url = format!(
        "/chat/channel/{stream_id}/topic/{}",
        utf8_percent_encode(topic, COMPONENT)
    );
    Notification {
        subtitle: Some(format!("#{} > {topic}", text(zulip, "stream"))),
        thread: Some(format!("chat:stream:{stream_id}:{topic}")),
        chat: Some(ChatTarget::Stream {
            stream_id,
            topic: topic.to_owned(),
        }),
        ..Notification::new(kind, message.sender, message.body, url)
    }
}

/// The app's direct message routes name the other people, by chat user id, in ascending order.
fn direct_message(zulip: &Value, alert: &Value, message: &Content<'_>) -> Notification {
    let own = zulip.get("user_id").and_then(Value::as_i64);
    let mut peers: Vec<i64> = match zulip.get("pm_users").and_then(Value::as_str) {
        Some(list) => ids(list)
            .into_iter()
            .filter(|id| Some(*id) != own)
            .collect(),
        None => vec![message.sender_id],
    };
    peers.sort_unstable();
    let joined = peers
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(",");
    Notification {
        subtitle: (peers.len() > 1).then(|| text(alert, "title").to_owned()),
        thread: Some(format!("chat:dm:{joined}")),
        chat: Some(ChatTarget::Private {
            recipients: vec![text(zulip, "sender_email").to_owned()],
            user_ids: peers,
        }),
        ..Notification::new(
            Kind::ChatDirect,
            message.sender,
            message.body,
            format!("/chat/dm/{joined}"),
        )
    }
}
