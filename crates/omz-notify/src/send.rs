use chrono::Utc;
use jiff::Timestamp;
use omz_core::{AppState, Result, settings};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tracing::{debug, info, warn};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::apns::{self, Outcome, Push};
use crate::hub::{self, Live};
use crate::model::{Device, InboxItem, Kind, Notification};
use crate::payload::apns_payload;
use crate::{ID, quiet, store};

/// What happened to one device.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Delivery {
    Sent,
    /// Apple refused the token as dead, so the device was removed.
    Removed,
    Failed,
    /// Apple push is not set up on this server.
    NotConfigured,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub(crate) struct DeviceResult {
    pub(crate) device_id: Uuid,
    pub(crate) name: Option<String>,
    pub(crate) result: Delivery,
    /// Apple's HTTP status, when it answered.
    pub(crate) status: Option<u16>,
    /// Apple's reason, such as `BadDeviceToken`.
    pub(crate) reason: Option<String>,
}

/// Notifies `person`: writes the inbox row, tells their open apps and pushes to their devices.
/// Returns the inbox row, or `None` when the module is off or the row cannot be written.
/// Pushing runs in the background and never fails the caller.
pub async fn send(state: &AppState, person: Uuid, notification: Notification) -> Option<InboxItem> {
    if !state.module(ID).is_some_and(|m| m.state().is_enabled()) {
        return None;
    }
    match record(state, person, &notification).await {
        Ok((item, unread)) => {
            let background = state.clone();
            let id = item.id;
            tokio::spawn(async move {
                match push(&background, person, id, &notification, unread).await {
                    Ok(results) => debug!(%person, ?results, "pushed"),
                    Err(error) => warn!(%error, %person, "push failed"),
                }
            });
            Some(item)
        }
        Err(error) => {
            warn!(%error, %person, kind = notification.kind.as_str(), "cannot record a notification");
            None
        }
    }
}

/// The name People shows for `person`, else their email, else "Someone", for notification titles.
pub async fn name_of(state: &AppState, person: Uuid) -> String {
    if let Ok(db) = state.db()
        && let Some(found) = store::person(db.pool(), person).await
    {
        return found.name;
    }
    match state.membership(person).await {
        Ok(membership) if !membership.email.is_empty() => membership.email,
        Ok(_) | Err(_) => "Someone".to_owned(),
    }
}

/// The person People lists with `email`, matched without regard to case.
pub async fn person_by_email(state: &AppState, email: &str) -> Option<Uuid> {
    store::person_by_email(state.db().ok()?.pool(), email).await
}

/// Writes the inbox row and publishes it and the new unread count; returns both.
pub(crate) async fn record(
    state: &AppState,
    person: Uuid,
    notification: &Notification,
) -> Result<(InboxItem, i64)> {
    let pool = state.db()?.pool();
    let actor = match notification.actor {
        Some(id) => store::person(pool, id).await,
        None => None,
    };
    let item = store::insert_inbox(pool, person, notification, actor.as_ref()).await?;
    let unread = store::unread_count(pool, person).await?;
    hub::publish(person, Live::Notification(Box::new(item.clone())));
    hub::publish(person, Live::Unread(unread));
    Ok((item, unread))
}

/// Pushes inbox row `id` to every device of `person`, unless their preferences or quiet hours hold it back.
pub(crate) async fn push(
    state: &AppState,
    person: Uuid,
    id: Uuid,
    notification: &Notification,
    badge: i64,
) -> Result<Vec<DeviceResult>> {
    let pool = state.db()?.pool();
    if held_back(pool, person, notification.kind).await? {
        return Ok(Vec::new());
    }
    let devices = store::devices(pool, person).await?;
    if devices.is_empty() {
        return Ok(Vec::new());
    }
    let stored = apns::stored(pool).await?;
    let Some(signer) = apns::signer(pool, &stored).await? else {
        return Ok(devices.into_iter().map(not_configured).collect());
    };
    let bearer = apns::provider_token(&signer, Utc::now().timestamp())?;
    let override_url = settings::get::<String>(pool, apns::URL_SETTING).await?;
    let payload = apns_payload(id, notification, badge);
    let client = apns::client()?;
    let mut results = Vec::with_capacity(devices.len());
    for device in devices {
        let base = apns::gateway(override_url.as_deref(), device.environment);
        let push = Push {
            base: &base,
            token: &device.token,
            topic: &device.bundle_id,
            bearer: &bearer,
            payload: &payload,
        };
        let outcome = apns::send(&client, &push).await;
        results.push(settle(pool, device, outcome).await?);
    }
    Ok(results)
}

/// Whether the person's preferences or quiet hours keep a push of `kind` in the inbox only.
async fn held_back(pool: &PgPool, person: Uuid, kind: Kind) -> Result<bool> {
    if kind == Kind::Test {
        return Ok(false);
    }
    let preferences = store::preferences(pool, person).await?;
    let quiet = preferences
        .quiet_hours
        .as_ref()
        .is_some_and(|window| quiet::active(window, Timestamp::now()));
    Ok(quiet || !preferences.allows(kind))
}

fn not_configured(device: Device) -> DeviceResult {
    DeviceResult {
        device_id: device.id,
        name: device.name,
        result: Delivery::NotConfigured,
        status: None,
        reason: None,
    }
}

/// Records what Apple said about `device`, forgetting it when its token is dead.
async fn settle(pool: &PgPool, device: Device, outcome: Outcome) -> Result<DeviceResult> {
    let (result, status, reason) = match outcome {
        Outcome::Sent => (Delivery::Sent, Some(200), None),
        Outcome::Gone { status, reason } => {
            gone(device.id, &reason);
            store::forget_device(pool, device.id).await?;
            (Delivery::Removed, Some(status), Some(reason))
        }
        Outcome::Failed { status, reason } => {
            failed(device.id, status, &reason);
            (Delivery::Failed, status, Some(reason))
        }
    };
    Ok(DeviceResult {
        device_id: device.id,
        name: device.name,
        result,
        status,
        reason,
    })
}

fn gone(device: Uuid, reason: &str) {
    info!(%device, %reason, "Apple rejected the device token; removing the device");
}

fn failed(device: Uuid, status: Option<u16>, reason: &str) {
    warn!(%device, ?status, %reason, "push failed");
}
