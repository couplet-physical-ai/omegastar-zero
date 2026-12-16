//! The push bouncer API Zulip calls when it decides a person should get a push.
//! See the crate docs for why the daemon plays this part.

use std::net::SocketAddr;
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

/// The host and port of a URL, which `no_proxy` matches.
fn authority(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    rest.split('/').next().unwrap_or(rest)
}

/// Environment for the Zulip container that makes the daemon its push bouncer, at
/// [`Config::bouncer_url`](omz_core::Config::bouncer_url).
/// Zulip sends its outgoing requests through an egress proxy that refuses private addresses,
/// so `no_proxy` lets the bouncer's host and port, and nothing else, skip it.
pub async fn zulip_env(state: &AppState) -> Result<Vec<(&'static str, String)>> {
    let credentials = credentials(state).await?;
    let url = state.config().bouncer_url();
    let bypass = authority(&url).to_owned();
    Ok(vec![
        ("SETTING_ZULIP_SERVICES_URL", url),
        ("no_proxy", bypass.clone()),
        ("NO_PROXY", bypass),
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

/// Serves the bouncer on [`Config::bouncer_listen`](omz_core::Config::bouncer_listen) for as long as the server
/// runs. Tests cannot bind the bridge address, so they run [`serve_at`] on loopback instead.
#[cfg_attr(test, mutants::skip)]
pub async fn serve(state: AppState) {
    let addr = state.config().bouncer_listen();
    serve_at(state, addr).await;
}

/// Serves the bouncer on `addr`. The bridge appears only once a container runs, so binding is retried.
pub(crate) async fn serve_at(state: AppState, addr: SocketAddr) {
    loop {
        if let Some(listener) = listen(addr).await {
            run(listener, state.clone()).await;
        }
        sleep(RETRY).await;
    }
}

async fn listen(addr: SocketAddr) -> Option<TcpListener> {
    TcpListener::bind(addr)
        .await
        .inspect(|_| info!(%addr, "serving the chat push bouncer"))
        .inspect_err(|error| debug!(%error, %addr, "container bridge not up yet"))
        .ok()
}

async fn run(listener: TcpListener, state: AppState) {
    if let Err(error) = axum::serve(listener, router(state)).await {
        warn!(%error, "the chat push bouncer stopped");
    }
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

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{Message, Parsed, authority, parse};
    use crate::model::{ChatTarget, Kind, Notification};

    #[test]
    fn the_proxy_bypass_is_the_host_and_port() {
        assert_eq!(
            authority("http://host.containers.internal:7445"),
            "host.containers.internal:7445"
        );
        assert_eq!(authority("http://192.0.2.5:7445/base"), "192.0.2.5:7445");
        assert_eq!(authority("bouncer:9"), "bouncer:9");
    }

    fn stream(subtitle: &str, topic: &str, extra: &Value) -> Value {
        let mut zulip = json!({
            "realm_url": "https://203.0.113.7:7443", "realm_name": "Team", "user_id": 10,
            "sender_id": 11, "sender_email": "user11@chat.omz.invalid",
            "recipient_type": "stream", "stream": "product", "stream_id": 12,
            "topic": topic, "message_ids": [345]
        });
        if let (Some(zulip), Some(extra)) = (zulip.as_object_mut(), extra.as_object()) {
            zulip.extend(extra.clone());
        }
        json!({
            "alert": {"title": format!("#product > {topic}"), "subtitle": subtitle, "body": "short"},
            "sound": "default", "badge": 0, "custom": {"zulip": zulip}
        })
    }

    fn gcm() -> Value {
        json!({"sender_full_name": "Mara Okafor", "content": "Roadmap draft is up in Docs", "event": "message"})
    }

    fn message(parsed: Parsed) -> Message {
        match parsed {
            Parsed::Message(message) => *message,
            other @ (Parsed::Read(_) | Parsed::Unknown) => panic!("not a message: {other:?}"),
        }
    }

    #[test]
    fn a_stream_mention_points_at_the_topic() {
        let parsed = message(parse(
            &stream("Mara Okafor mentioned you:", "Q1 roadmap", &json!({})),
            &gcm(),
        ));
        let expected = Notification {
            subtitle: Some("#product > Q1 roadmap".into()),
            thread: Some("chat:stream:12:Q1 roadmap".into()),
            chat: Some(ChatTarget::Stream {
                stream_id: 12,
                topic: "Q1 roadmap".into(),
            }),
            data: json!({"message_id": 345, "sender_id": 11}),
            ..Notification::new(
                Kind::ChatMention,
                "Mara Okafor",
                "Roadmap draft is up in Docs",
                "/chat/channel/12/topic/Q1%20roadmap",
            )
        };
        assert_eq!(parsed.notification, expected);
        assert_eq!(parsed.sender_id, 11);
    }

    #[test]
    fn other_stream_pushes_are_followed_topics_unless_a_group_is_mentioned() {
        let followed = message(parse(
            &stream("Mara Okafor:", "a/b & c?", &json!({})),
            &gcm(),
        ));
        assert_eq!(followed.notification.kind, Kind::ChatFollowed);
        assert_eq!(
            followed.notification.url,
            "/chat/channel/12/topic/a%2Fb%20%26%20c%3F"
        );
        let group = json!({"mentioned_user_group_id": 4, "mentioned_user_group_name": "design"});
        let mentioned = message(parse(
            &stream("Mara Okafor mentioned @design:", "x", &group),
            &gcm(),
        ));
        assert_eq!(mentioned.notification.kind, Kind::ChatMention);
        let grouped = message(parse(&stream("Mara Okafor:", "x", &group), &gcm()));
        assert_eq!(grouped.notification.kind, Kind::ChatMention);
        let kept = message(parse(
            &stream("Mara Okafor:", "it's (done)! ~*-_.", &json!({})),
            &gcm(),
        ));
        assert_eq!(
            kept.notification.url,
            "/chat/channel/12/topic/it's%20(done)!%20~*-_."
        );
    }

    fn direct(pm_users: Option<&str>, title: &str) -> Value {
        let mut zulip = json!({
            "user_id": 10, "sender_id": 11, "sender_email": "mara@example.com",
            "recipient_type": "private", "message_ids": [77]
        });
        if let (Some(users), Some(zulip)) = (pm_users, zulip.as_object_mut()) {
            zulip.insert("pm_users".into(), json!(users));
        }
        json!({"alert": {"title": title, "subtitle": "", "body": "hi"}, "custom": {"zulip": zulip}})
    }

    #[test]
    fn a_direct_message_names_the_other_people() {
        let one = message(parse(&direct(None, "Mara Okafor"), &gcm()));
        let expected = Notification {
            thread: Some("chat:dm:11".into()),
            chat: Some(ChatTarget::Private {
                recipients: vec!["mara@example.com".into()],
                user_ids: vec![11],
            }),
            data: json!({"message_id": 77, "sender_id": 11}),
            ..Notification::new(
                Kind::ChatDirect,
                "Mara Okafor",
                "Roadmap draft is up in Docs",
                "/chat/dm/11",
            )
        };
        assert_eq!(one.notification, expected);
        let group = message(parse(
            &direct(Some("13,10,11"), "Ada, Mara Okafor, Tomas"),
            &gcm(),
        ));
        assert_eq!(group.notification.url, "/chat/dm/11,13");
        assert_eq!(group.notification.thread.as_deref(), Some("chat:dm:11,13"));
        assert_eq!(
            group.notification.subtitle.as_deref(),
            Some("Ada, Mara Okafor, Tomas")
        );
        let ChatTarget::Private { user_ids, .. } = group.notification.chat.unwrap() else {
            panic!("not private");
        };
        assert_eq!(user_ids, [11, 13]);
    }

    #[test]
    fn without_the_fcm_payload_the_apns_alert_is_used() {
        let only_apns = message(parse(&direct(None, "Mara Okafor"), &Value::Null));
        assert_eq!(only_apns.notification.title, "Mara Okafor");
        assert_eq!(only_apns.notification.body, "hi");
    }

    #[test]
    fn removals_list_the_read_messages_and_the_rest_is_unknown() {
        let remove = json!({"badge": 0, "custom": {"zulip": {"event": "remove", "zulip_message_ids": "3, 4,x"}}});
        assert_eq!(parse(&remove, &Value::Null), Parsed::Read(vec![3, 4]));
        let no_sender =
            json!({"custom": {"zulip": {"recipient_type": "private", "message_ids": [1]}}});
        let no_message =
            json!({"custom": {"zulip": {"recipient_type": "private", "sender_id": 1}}});
        let odd_kind = json!({"custom": {"zulip": {"recipient_type": "channel", "sender_id": 1, "message_ids": [1]}}});
        for apns in [json!({}), no_sender, no_message, odd_kind] {
            assert_eq!(parse(&apns, &gcm()), Parsed::Unknown, "{apns}");
        }
    }
}
