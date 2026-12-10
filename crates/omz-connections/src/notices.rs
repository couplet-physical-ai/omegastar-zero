//! Notifications the Connections module sends about access requests.

use omz_core::{AppState, Result};
use omz_identity::kc::Keycloak;
use omz_notify::{Kind, Notification, name_of, send};
use serde_json::json;
use tracing::warn;
use uuid::Uuid;

use crate::rows::RequestRow;

async fn connection_name(state: &AppState, request: &RequestRow) -> String {
    let name: Option<String> = match state.db() {
        Ok(db) => sqlx::query_scalar("SELECT name FROM omz.connections WHERE id = $1")
            .bind(request.connection_id)
            .fetch_optional(db.pool())
            .await
            .unwrap_or_default(),
        Err(_) => None,
    };
    name.unwrap_or_else(|| request.connection_slug.clone())
}

/// Who decides on requests for a connection: its approvers, people and group members,
/// or the people holding `admin` or `connections:admin` when it names none.
async fn deciders(state: &AppState, connection: Uuid) -> Result<Vec<Uuid>> {
    let rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT target_kind, target_id FROM omz.connections_approvers WHERE connection_id = $1",
    )
    .bind(connection)
    .fetch_all(state.db()?.pool())
    .await?;
    let mut people: Vec<Uuid> = rows
        .iter()
        .filter(|(kind, _)| kind == "person")
        .map(|(_, id)| *id)
        .collect();
    let groups: Vec<Uuid> = rows
        .iter()
        .filter(|(kind, _)| kind == "group")
        .map(|(_, id)| *id)
        .collect();
    if rows.is_empty() || !groups.is_empty() {
        let kc = Keycloak::new(state).await?;
        let mut users = Vec::new();
        for group in groups {
            users.extend(kc.group_members(group).await?);
        }
        if rows.is_empty() {
            users.extend(kc.role_users("admin").await?);
            users.extend(kc.role_users("connections:admin").await?);
        }
        people.extend(users.into_iter().map(|user| user.id));
    }
    people.sort_unstable();
    people.dedup();
    Ok(people)
}

/// Asks everyone who may decide on `request`, except the requester, to approve or deny it.
pub(crate) async fn requested(state: &AppState, request: &RequestRow) {
    let people = match deciders(state, request.connection_id).await {
        Ok(people) => people,
        Err(error) => {
            warn!(%error, request = %request.id, "cannot find who decides on an access request");
            return;
        }
    };
    let who = name_of(state, request.requester).await;
    let name = connection_name(state, request).await;
    for person in people
        .into_iter()
        .filter(|person| *person != request.requester)
    {
        let notification = Notification {
            subtitle: Some(format!("{name} · {} access", request.level)),
            actor: Some(request.requester),
            thread: Some(format!("connections:{}", request.connection_slug)),
            data: json!({"request_id": request.id, "connection": request.connection_slug, "level": request.level}),
            ..Notification::new(
                Kind::ConnectionRequest,
                format!("{who} asks for access"),
                request.reason.clone(),
                "/connections",
            )
        };
        send(state, person, notification).await;
    }
}

/// Tells the requester how `decider` decided, unless they decided on their own request.
pub(crate) async fn decided(state: &AppState, request: &RequestRow, decider: Uuid) {
    let (kind, verb) = match request.status.as_str() {
        "approved" => (Kind::ConnectionApproved, "approved"),
        "denied" => (Kind::ConnectionDenied, "denied"),
        _ => return,
    };
    if decider == request.requester {
        return;
    }
    let who = name_of(state, decider).await;
    let name = connection_name(state, request).await;
    let notification = Notification {
        actor: Some(decider),
        thread: Some(format!("connections:{}", request.connection_slug)),
        data: json!({"request_id": request.id, "connection": request.connection_slug, "level": request.level}),
        ..Notification::new(
            kind,
            format!("Access to {name} {verb}"),
            format!("{who} {verb} your {} access.", request.level),
            "/connections",
        )
    };
    send(state, request.requester, notification).await;
}
