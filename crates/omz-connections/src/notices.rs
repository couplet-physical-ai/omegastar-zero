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

/// What approvers hear about `request`, which `who` made for connection `name`.
fn request_notice(request: &RequestRow, who: &str, name: &str) -> Notification {
    Notification {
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
    }
}

/// What the requester hears once `decider`, named `who`, decided; nothing while it is pending.
fn decision_notice(
    request: &RequestRow,
    decider: Uuid,
    who: &str,
    name: &str,
) -> Option<Notification> {
    let (kind, verb) = match request.status.as_str() {
        "approved" => (Kind::ConnectionApproved, "approved"),
        "denied" => (Kind::ConnectionDenied, "denied"),
        _ => return None,
    };
    Some(Notification {
        actor: Some(decider),
        thread: Some(format!("connections:{}", request.connection_slug)),
        data: json!({"request_id": request.id, "connection": request.connection_slug, "level": request.level}),
        ..Notification::new(
            kind,
            format!("Access to {name} {verb}"),
            format!("{who} {verb} your {} access.", request.level),
            "/connections",
        )
    })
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
    let notification = request_notice(request, &who, &connection_name(state, request).await);
    for person in people
        .into_iter()
        .filter(|person| *person != request.requester)
    {
        send(state, person, notification.clone()).await;
    }
}

/// Tells the requester how `decider` decided, unless they decided on their own request.
pub(crate) async fn decided(state: &AppState, request: &RequestRow, decider: Uuid) {
    if decider == request.requester {
        return;
    }
    let who = name_of(state, decider).await;
    let name = connection_name(state, request).await;
    if let Some(notification) = decision_notice(request, decider, &who, &name) {
        send(state, request.requester, notification).await;
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use omz_notify::{Kind, Notification};
    use serde_json::json;
    use uuid::Uuid;

    use super::{decision_notice, request_notice};
    use crate::rows::RequestRow;

    fn request(status: &str) -> RequestRow {
        RequestRow {
            id: Uuid::from_u128(1),
            requester: Uuid::from_u128(2),
            connection_id: Uuid::from_u128(3),
            connection_slug: "files".into(),
            level: "read".into(),
            reason: "Quarterly report".into(),
            status: status.into(),
            decided_by: None,
            created_at: Utc::now(),
            decided_at: None,
        }
    }

    fn data() -> serde_json::Value {
        json!({"request_id": Uuid::from_u128(1), "connection": "files", "level": "read"})
    }

    #[test]
    fn approvers_get_the_request_with_its_id_and_thread() {
        let expected = Notification {
            subtitle: Some("Files · read access".into()),
            actor: Some(Uuid::from_u128(2)),
            thread: Some("connections:files".into()),
            data: data(),
            ..Notification::new(
                Kind::ConnectionRequest,
                "Mara asks for access",
                "Quarterly report",
                "/connections",
            )
        };
        assert_eq!(
            request_notice(&request("pending"), "Mara", "Files"),
            expected
        );
    }

    #[test]
    fn requesters_hear_each_decision_and_nothing_while_pending() {
        let ada = Uuid::from_u128(9);
        for (status, kind) in [
            ("approved", Kind::ConnectionApproved),
            ("denied", Kind::ConnectionDenied),
        ] {
            let expected = Notification {
                actor: Some(ada),
                thread: Some("connections:files".into()),
                data: data(),
                ..Notification::new(
                    kind,
                    format!("Access to Files {status}"),
                    format!("Ada {status} your read access."),
                    "/connections",
                )
            };
            assert_eq!(
                decision_notice(&request(status), ada, "Ada", "Files"),
                Some(expected)
            );
        }
        assert_eq!(
            decision_notice(&request("pending"), ada, "Ada", "Files"),
            None
        );
    }
}
