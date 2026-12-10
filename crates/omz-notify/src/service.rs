//! `notify.send`: notifications from service modules, and from anyone else who holds `notify:send`.

use axum::Json;
use axum::extract::State;
use omz_core::{Actor, AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::model::{Kind, Notification};
use crate::send::send;

/// The permission behind `notify.send`. Service modules hold it; admins hold every permission.
pub(crate) const SEND: &str = "notify:send";
const MAX_RECIPIENTS: usize = 100;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SendInput {
    /// Ids of the people to notify, at most 100.
    to: Vec<Uuid>,
    title: String,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    body: String,
    /// App path the notification opens, such as `/p/hello.greetings`.
    url: String,
    /// The person who caused it.
    #[serde(default)]
    actor: Option<Uuid>,
    /// Groups banners on the device.
    #[serde(default)]
    thread: Option<String>,
    /// Extra fields for the app, sent as `omz.data`; the server adds `sender`, the caller's id.
    #[serde(default)]
    #[schema(value_type = Object)]
    data: Value,
}

/// One inbox row written.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct SentItem {
    person_id: Uuid,
    id: Uuid,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Sent {
    /// The inbox rows written; empty while notifications are off.
    items: Vec<SentItem>,
}

fn invalid(message: &str) -> Error {
    Error::BadRequest {
        code: "invalid_notification",
        message: message.to_owned(),
    }
}

#[utoipa::path(post, path = "/api/v1/notify/send", operation_id = "notify.send", tag = "notify",
    summary = "Send a notification to people's inboxes and phones (notify:send, which service modules hold)",
    request_body = SendInput, responses((status = 200, description = "The inbox rows written", body = Sent)))]
pub(crate) async fn send_to(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<SendInput>,
) -> Result<Json<Sent>> {
    actor.require(SEND)?;
    let mut people = input.to.clone();
    people.sort();
    people.dedup();
    if people.is_empty() || people.len() > MAX_RECIPIENTS {
        return Err(invalid("to must name 1 to 100 people"));
    }
    if input.title.trim().is_empty() {
        return Err(invalid("title must not be empty"));
    }
    if !input.url.starts_with('/') {
        return Err(invalid("url must be an app path starting with /"));
    }
    let mut data = match input.data {
        Value::Object(map) => map,
        Value::Null => Map::new(),
        other @ (Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_)) => {
            Map::from_iter([("value".to_owned(), other)])
        }
    };
    data.insert("sender".to_owned(), json!(actor.person()));
    let notification = Notification {
        subtitle: input.subtitle,
        actor: input.actor,
        thread: input.thread,
        data: Value::Object(data),
        ..Notification::new(Kind::Module, input.title, input.body, input.url)
    };
    let mut items = Vec::new();
    for person in people {
        if let Some(item) = send(&state, person, notification.clone()).await {
            items.push(SentItem {
                person_id: person,
                id: item.id,
            });
        }
    }
    Ok(Json(Sent { items }))
}
