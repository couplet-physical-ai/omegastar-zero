use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream, StreamExt};
use omz_core::{Actor, AppState, Error, ListQuery, Result, audit, settings};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::broadcast::error::RecvError;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::apns::{self, ApnsView, Signer, Stored};
use crate::hub::{self, Live};
use crate::model::{
    Category, ChatTarget, Device, Environment, InboxItem, InboxQuery, Kind, Notification,
    PersonRef, Platform, Preferences, QuietHours,
};
use crate::send::{self, Delivery, DeviceResult};
use crate::store::{self, Filter, NewDevice, Selection};
use crate::{chat, crypto, quiet, service};

pub(crate) const READ: &str = "notify:read";
pub(crate) const WRITE: &str = "notify:write";
pub(crate) const ADMIN: &str = "notify:admin";
const TOKEN_LIMIT: usize = 200;

#[derive(OpenApi)]
#[openapi(
    paths(
        register_device, list_devices, remove_device, inbox, mark_read, events,
        get_preferences, set_preferences, get_apns, set_apns, clear_apns, test, service::send_to
    ),
    components(schemas(
        RegisterDevice, Device, DeviceList, Platform, Environment, InboxItem, InboxPage, ReadInput,
        Unread, Preferences, QuietHours, ApnsView, ApnsInput, TestResult, DeviceResult, Delivery,
        Kind, Category, ChatTarget, PersonRef
    )),
    tags((name = "notify", description = "Your notification inbox, devices and push preferences"))
)]
pub(crate) struct ApiDoc;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/notify/devices",
            post(register_device).get(list_devices),
        )
        .route("/api/v1/notify/devices/{id}", delete(remove_device))
        .route("/api/v1/notify/inbox", get(inbox))
        .route("/api/v1/notify/inbox/read", post(mark_read))
        .route("/api/v1/notify/events", get(events))
        .route(
            "/api/v1/notify/preferences",
            get(get_preferences).put(set_preferences),
        )
        .route(
            "/api/v1/notify/apns",
            get(get_apns).put(set_apns).delete(clear_apns),
        )
        .route("/api/v1/notify/test", post(test))
        .route("/api/v1/notify/send", post(service::send_to))
        .with_state(state)
}

fn person(actor: &Actor, permission: &str) -> Result<Uuid> {
    actor.require(permission)?;
    actor.person().ok_or(Error::Unauthorized)
}

/// A `.p8` key that does not read, as a failure of the body field `key_p8`.
fn key_field(error: Error) -> Error {
    if matches!(
        error,
        Error::Domain {
            code: "invalid_apns_key",
            ..
        }
    ) {
        Error::field(
            "invalid_apns_key",
            "key_p8",
            "Paste the whole AuthKey .p8 file, including the BEGIN and END lines",
        )
    } else {
        error
    }
}

fn bad_request(code: &'static str, message: &str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RegisterDevice {
    platform: Platform,
    /// The APNs device token in hex.
    token: String,
    /// The app's bundle id, used as the APNs topic.
    bundle_id: String,
    environment: Environment,
    /// A name to tell devices apart, such as "Ada's iPhone".
    name: Option<String>,
}

impl RegisterDevice {
    fn parse(self) -> Result<NewDevice> {
        let token = self.token.trim().to_ascii_lowercase();
        let hex = !token.is_empty()
            && token.len() <= TOKEN_LIMIT
            && token.bytes().all(|b| b.is_ascii_hexdigit());
        if !hex {
            return Err(Error::field(
                "invalid_device_token",
                "token",
                "Use the APNs device token in hex",
            ));
        }
        let bundle_id = self.bundle_id.trim().to_owned();
        if bundle_id.is_empty() {
            return Err(Error::field(
                "invalid_bundle_id",
                "bundle_id",
                "A bundle id is required",
            ));
        }
        let Platform::Ios = self.platform;
        Ok(NewDevice {
            token,
            bundle_id,
            environment: self.environment,
            name: self
                .name
                .map(|name| name.trim().to_owned())
                .filter(|name| !name.is_empty()),
        })
    }
}

#[utoipa::path(post, path = "/api/v1/notify/devices", operation_id = "notify.device_register", tag = "notify",
    summary = "Register this phone for push notifications; registering a known token moves it to you",
    request_body = RegisterDevice,
    responses((status = 200, description = "The registered device", body = Device)))]
async fn register_device(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<RegisterDevice>,
) -> Result<Json<Device>> {
    let person = person(&actor, WRITE)?;
    let new = input.parse()?;
    let device = store::upsert_device(state.db()?.pool(), person, &new).await?;
    chat::follow(&state, person);
    Ok(Json(device))
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct DeviceList {
    items: Vec<Device>,
    next_cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/notify/devices", operation_id = "notify.device_list", tag = "notify",
    summary = "List the phones that receive your push notifications",
    responses((status = 200, description = "Your devices", body = DeviceList)))]
async fn list_devices(State(state): State<AppState>, actor: Actor) -> Result<Json<DeviceList>> {
    let person = person(&actor, READ)?;
    Ok(Json(DeviceList {
        items: store::devices(state.db()?.pool(), person).await?,
        next_cursor: None,
    }))
}

#[utoipa::path(delete, path = "/api/v1/notify/devices/{id}", operation_id = "notify.device_remove", tag = "notify",
    summary = "Stop push notifications to one of your phones, for example on sign-out",
    params(("id" = Uuid, Path, description = "Device id")),
    responses((status = 204, description = "Removed"), (status = 404, description = "No such device of yours")))]
async fn remove_device(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    let person = person(&actor, WRITE)?;
    if store::delete_device(state.db()?.pool(), person, id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(Error::NotFound { what: "device" })
    }
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct InboxPage {
    items: Vec<InboxItem>,
    next_cursor: Option<String>,
    unread_count: i64,
}

#[utoipa::path(get, path = "/api/v1/notify/inbox", operation_id = "notify.inbox", tag = "notify",
    summary = "List your notifications, newest first, with the unread count",
    params(InboxQuery),
    responses((status = 200, description = "A page of notifications", body = InboxPage)))]
async fn inbox(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<InboxQuery>,
) -> Result<Json<InboxPage>> {
    let person = person(&actor, READ)?;
    let pool = state.db()?.pool();
    let filter = if query.unread == Some(true) {
        Filter::Unread
    } else {
        Filter::All
    };
    let list = ListQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let page = store::inbox(pool, person, filter, &list).await?;
    Ok(Json(InboxPage {
        items: page.items,
        next_cursor: page.next_cursor,
        unread_count: store::unread_count(pool, person).await?,
    }))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadInput {
    /// Notifications to mark read.
    ids: Option<Vec<Uuid>>,
    /// Mark every notification read.
    #[serde(default)]
    all: bool,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct Unread {
    unread_count: i64,
}

#[utoipa::path(post, path = "/api/v1/notify/inbox/read", operation_id = "notify.inbox_read", tag = "notify",
    summary = "Mark some or all of your notifications read",
    request_body = ReadInput,
    responses((status = 200, description = "The unread count after marking", body = Unread)))]
async fn mark_read(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<ReadInput>,
) -> Result<Json<Unread>> {
    let person = person(&actor, WRITE)?;
    let selection = match (input.all, input.ids) {
        (true, _) => Selection::All,
        (false, Some(ids)) => Selection::Ids(ids),
        (false, None) => return Err(bad_request("nothing_to_mark", "send ids or all: true")),
    };
    let pool = state.db()?.pool();
    store::mark_read(pool, person, &selection).await?;
    let unread_count = store::unread_count(pool, person).await?;
    hub::publish(person, Live::Unread(unread_count));
    Ok(Json(Unread { unread_count }))
}

fn event(live: Live) -> Result<Event, axum::Error> {
    match live {
        Live::Notification(item) => Event::default().event("notification").json_data(item),
        Live::Unread(count) => Event::default()
            .event("unread")
            .json_data(json!({"unread_count": count})),
    }
}

#[utoipa::path(get, path = "/api/v1/notify/events", operation_id = "notify.events", tag = "notify",
    summary = "Stream your new notifications and unread count as server-sent events",
    responses((status = 200, description = "`notification` events carry an inbox item, `unread` events `{unread_count}`; the first event is the current unread count",
        content_type = "text/event-stream", body = InboxItem)))]
async fn events(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Sse<impl Stream<Item = Result<Event, axum::Error>>>> {
    let person = person(&actor, READ)?;
    let receiver = hub::subscribe(person);
    let unread = store::unread_count(state.db()?.pool(), person).await?;
    chat::follow(&state, person);
    let first = stream::once(async move { event(Live::Unread(unread)) });
    let rest = stream::unfold(receiver, |mut receiver| async move {
        loop {
            match receiver.recv().await {
                Ok(live) => return Some((event(live), receiver)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return None,
            }
        }
    });
    Ok(Sse::new(first.chain(rest)).keep_alive(KeepAlive::default()))
}

#[utoipa::path(get, path = "/api/v1/notify/preferences", operation_id = "notify.preferences_get", tag = "notify",
    summary = "Show which notification kinds push to your phones, and your quiet hours",
    responses((status = 200, description = "Your preferences", body = Preferences)))]
async fn get_preferences(State(state): State<AppState>, actor: Actor) -> Result<Json<Preferences>> {
    let person = person(&actor, READ)?;
    Ok(Json(store::preferences(state.db()?.pool(), person).await?))
}

#[utoipa::path(put, path = "/api/v1/notify/preferences", operation_id = "notify.preferences_set", tag = "notify",
    summary = "Choose which notification kinds push to your phones, and set quiet hours",
    request_body = Preferences,
    responses((status = 200, description = "Your preferences", body = Preferences)))]
async fn set_preferences(
    State(state): State<AppState>,
    actor: Actor,
    Json(preferences): Json<Preferences>,
) -> Result<Json<Preferences>> {
    let person = person(&actor, WRITE)?;
    if let Some(window) = &preferences.quiet_hours {
        quiet::check(window)?;
    }
    store::set_preferences(state.db()?.pool(), person, &preferences).await?;
    Ok(Json(preferences))
}

#[utoipa::path(get, path = "/api/v1/notify/apns", operation_id = "notify.apns_get", tag = "notify",
    summary = "Show the Apple push setup of this server",
    responses((status = 200, description = "The Apple push setup", body = ApnsView)))]
async fn get_apns(State(state): State<AppState>, actor: Actor) -> Result<Json<ApnsView>> {
    actor.require(ADMIN)?;
    Ok(Json(apns::stored(state.db()?.pool()).await?.view()))
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApnsInput {
    /// The 10-character Apple developer team id.
    team_id: String,
    /// The id of the APNs auth key.
    key_id: String,
    /// The app's bundle id.
    bundle_id: String,
    environment: Environment,
    /// The `.p8` key file as PEM text; leave out to keep the stored key.
    key_p8: Option<String>,
}

#[utoipa::path(put, path = "/api/v1/notify/apns", operation_id = "notify.apns_set", tag = "notify",
    summary = "Set up Apple push delivery with your team id, key id, bundle id and .p8 key",
    request_body = ApnsInput,
    responses((status = 200, description = "The Apple push setup", body = ApnsView),
        (status = 400, description = "The key is not an Apple .p8 key")))]
async fn set_apns(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<ApnsInput>,
) -> Result<Json<ApnsView>> {
    actor.require(ADMIN)?;
    let pool = state.db()?.pool();
    let team_id = input.team_id.trim().to_owned();
    let key_id = input.key_id.trim().to_owned();
    for (field, value, message) in [
        ("team_id", &team_id, "A team id is required"),
        ("key_id", &key_id, "A key id is required"),
    ] {
        if value.is_empty() {
            return Err(Error::field("invalid_apns_setup", field, message));
        }
    }
    let key = match input.key_p8 {
        Some(pem) => {
            Signer::new(&team_id, &key_id, &pem).map_err(key_field)?;
            Some(crypto::seal(pool, pem.as_bytes()).await?)
        }
        None => apns::stored(pool).await?.key,
    };
    let stored = Stored {
        team_id,
        key_id,
        bundle_id: input.bundle_id.trim().to_owned(),
        environment: input.environment,
        key,
    };
    let mut tx = pool.begin().await?;
    settings::set(&mut *tx, apns::CONFIG_SETTING, &stored).await?;
    let view = stored.view();
    audit::record(
        &mut *tx,
        &actor,
        "notify.apns_set",
        "notify.apns",
        &json!(view),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(view))
}

#[utoipa::path(delete, path = "/api/v1/notify/apns", operation_id = "notify.apns_clear", tag = "notify",
    summary = "Remove the Apple push setup and key; pushes stop, the inbox keeps working",
    responses((status = 204, description = "Removed")))]
async fn clear_apns(State(state): State<AppState>, actor: Actor) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query("DELETE FROM omz.settings WHERE key = $1")
        .bind(apns::CONFIG_SETTING)
        .execute(&mut *tx)
        .await?;
    audit::record(
        &mut *tx,
        &actor,
        "notify.apns_clear",
        "notify.apns",
        &json!({}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct TestResult {
    /// The test notification's inbox id.
    inbox_id: Uuid,
    /// One entry per registered device; empty when you have none.
    devices: Vec<DeviceResult>,
}

#[utoipa::path(post, path = "/api/v1/notify/test", operation_id = "notify.test", tag = "notify",
    summary = "Send a test notification to your inbox and phones and report each phone's result",
    responses((status = 200, description = "Per-device results", body = TestResult)))]
async fn test(State(state): State<AppState>, actor: Actor) -> Result<Json<TestResult>> {
    let person = person(&actor, WRITE)?;
    let notification = Notification::new(
        Kind::Test,
        "Test notification",
        "Notifications reach this device.",
        "/notifications",
    );
    let (item, unread) = send::record(&state, person, &notification).await?;
    let devices = send::push(&state, person, item.id, &notification, unread).await?;
    Ok(Json(TestResult {
        inbox_id: item.id,
        devices,
    }))
}
