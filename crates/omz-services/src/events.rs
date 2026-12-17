//! Events for services that subscribe in their manifest: people and group changes, read from the audit log
//! and posted to the service's webhook in order, each at least once.

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::{AppState, Result};
use serde::Serialize;
use serde_json::Value;
use sqlx::FromRow;
use tracing::debug;
use uuid::Uuid;

use crate::proxy::ACTOR_HEADER;
use crate::runtime;
use crate::store::{self, Row, Status};
use crate::token::{Who, claims, signer};

/// Audit actions and the events they become.
const ACTIONS: [(&str, &str); 7] = [
    ("people.create", "person.created"),
    ("people.update", "person.updated"),
    ("people.email_primary", "person.updated"),
    ("people.deactivate", "person.deactivated"),
    ("people.delete", "person.deleted"),
    ("access.group.member_add", "group.member_added"),
    ("access.group.member_remove", "group.member_removed"),
];
const BATCH: i64 = 100;

#[derive(Debug, FromRow)]
struct Entry {
    id: Uuid,
    at: DateTime<Utc>,
    action: String,
    target: String,
    data: Value,
}

/// What a service's webhook receives.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct Event {
    pub(crate) id: Uuid,
    #[serde(rename = "type")]
    pub(crate) kind: &'static str,
    pub(crate) at: DateTime<Utc>,
    pub(crate) person_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) group_id: Option<Uuid>,
    pub(crate) data: Value,
}

fn event(entry: Entry) -> Option<Event> {
    let kind = ACTIONS
        .iter()
        .find(|(action, _)| *action == entry.action)
        .map(|(_, kind)| *kind)?;
    let (target_kind, target_id) = entry.target.split_once(':')?;
    let target_id = Uuid::parse_str(target_id).ok();
    let (person_id, group_id) = match target_kind {
        "person" => (target_id, None),
        "group" => (
            entry
                .data
                .get("user")
                .and_then(Value::as_str)
                .and_then(|u| Uuid::parse_str(u).ok()),
            target_id,
        ),
        _ => return None,
    };
    Some(Event {
        id: entry.id,
        kind,
        at: entry.at,
        person_id,
        group_id,
        data: entry.data,
    })
}

/// Sends every running subscriber the events since its cursor. A new subscriber starts from now.
pub(crate) async fn dispatch(state: &AppState) -> Result<()> {
    let pool = state.db()?.pool();
    for row in store::all(pool).await? {
        if row.enabled && row.status() == Status::Running && row.manifest.events.is_some() {
            deliver(state, &row).await?;
        }
    }
    Ok(())
}

async fn deliver(state: &AppState, row: &Row) -> Result<()> {
    let pool = state.db()?.pool();
    let Some(cursor) = row.events_cursor else {
        let last: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM omz.audit_log ORDER BY id DESC LIMIT 1")
                .fetch_optional(pool)
                .await?;
        return store::set_cursor(pool, &row.id, last.unwrap_or(Uuid::nil())).await;
    };
    let actions: Vec<&str> = ACTIONS.iter().map(|(action, _)| *action).collect();
    let entries: Vec<Entry> = sqlx::query_as(
        "SELECT id, at, action, target, data FROM omz.audit_log \
         WHERE id > $1 AND action = ANY($2) ORDER BY id LIMIT $3",
    )
    .bind(cursor)
    .bind(&actions)
    .bind(BATCH)
    .fetch_all(pool)
    .await?;
    for entry in entries {
        let id = entry.id;
        let wanted = event(entry).filter(|e| row.manifest.wants(e.kind));
        if let Some(event) = wanted
            && !post(state, row, &event).await?
        {
            return Ok(());
        }
        store::set_cursor(pool, &row.id, id).await?;
    }
    Ok(())
}

/// Posts `event` to the module's webhook with a system actor token; `false` when it was not taken.
async fn post(state: &AppState, row: &Row, event: &Event) -> Result<bool> {
    let Some(webhook) = row.manifest.events.as_ref().map(|e| &e.webhook) else {
        return Ok(true);
    };
    let system = Who {
        id: Uuid::nil(),
        email: String::new(),
        name: "Omegastar Zero".to_owned(),
        kind: "system",
        key_id: None,
    };
    let token = signer(state)
        .await?
        .sign(&claims(&row.id, system, Vec::new()))?;
    let addr = runtime::address(state, &row.manifest, row.port()).await?;
    let sent = state
        .http()
        .post(format!("http://{addr}{webhook}"))
        .header(ACTOR_HEADER, token)
        .json(event)
        .send()
        .await
        .map(|response| response.status());
    debug!(module = %row.id, answer = ?sent, "event posted");
    Ok(sent.as_ref().is_ok_and(StatusCode::is_success))
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use serde_json::json;
    use uuid::Uuid;

    use super::{Entry, event};

    fn entry(action: &str, target: &str, data: serde_json::Value) -> Entry {
        Entry {
            id: Uuid::from_u128(1),
            at: Utc::now(),
            action: action.into(),
            target: target.into(),
            data,
        }
    }

    #[test]
    fn audit_entries_become_people_and_group_events() {
        let person = Uuid::from_u128(7);
        let group = Uuid::from_u128(8);
        let created = event(entry(
            "people.create",
            &format!("person:{person}"),
            json!({"email": "a@example.com"}),
        ))
        .unwrap();
        assert_eq!(
            (created.kind, created.person_id, created.group_id),
            ("person.created", Some(person), None)
        );
        assert_eq!(created.data["email"], "a@example.com");
        for (action, kind) in [
            ("people.update", "person.updated"),
            ("people.email_primary", "person.updated"),
            ("people.deactivate", "person.deactivated"),
            ("people.delete", "person.deleted"),
        ] {
            assert_eq!(
                event(entry(action, &format!("person:{person}"), json!({})))
                    .unwrap()
                    .kind,
                kind
            );
        }
        for (action, kind) in [
            ("access.group.member_add", "group.member_added"),
            ("access.group.member_remove", "group.member_removed"),
        ] {
            let found = event(entry(
                action,
                &format!("group:{group}"),
                json!({"user": person}),
            ))
            .unwrap();
            assert_eq!(
                (found.kind, found.person_id, found.group_id),
                (kind, Some(person), Some(group))
            );
        }
        let wire = serde_json::to_value(&created).unwrap();
        assert_eq!(wire["type"], "person.created");
        assert!(wire.get("group_id").is_none());
    }

    #[test]
    fn other_entries_are_not_events() {
        let person = Uuid::from_u128(7);
        assert!(
            event(entry(
                "people.photo_upload",
                &format!("person:{person}"),
                json!({})
            ))
            .is_none()
        );
        assert!(event(entry("people.create", "nobody", json!({}))).is_none());
        assert!(event(entry("people.create", &format!("team:{person}"), json!({}))).is_none());
    }
}
