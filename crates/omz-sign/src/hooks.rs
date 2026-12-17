//! Webhooks from the signing engine: checked against the engine's hook secret, compared with what the server
//! heard before, and turned into notifications for the sender (viewed, signed, completed, declined) and live
//! updates for their open screens. A completed document's signed PDF and certificate are kept in OMZ.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use omz_notify::{Kind as NotifyKind, Notification, send};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use sqlx::Row;
use tracing::warn;
use uuid::Uuid;

use crate::api::Caller;
use crate::documents::fetch;
use crate::engine::{self, HOOK_SECRET};
use crate::live::{self, Change};
use crate::model::id_text;
use crate::{ID, files, people};

pub(crate) const PATH: &str = "/api/v1/sign/hooks";
const SECRET_HEADER: &str = "x-documenso-secret";

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route(PATH, post(receive))
}

/// What one recipient did, as the webhook tells it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Step {
    pub(crate) recipient: i64,
    pub(crate) name: String,
    pub(crate) opened: bool,
    pub(crate) signed: bool,
    pub(crate) declined: bool,
    pub(crate) reason: Option<String>,
    /// Signers and approvers sign; viewers only open and are done.
    pub(crate) role: String,
}

/// Each recipient's step in the webhook's document. Copies are left out:
/// the engine marks a copy signed from the start, and it does nothing itself.
pub(crate) fn steps(document: &Value) -> Vec<Step> {
    document
        .get("recipients")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |all| {
            all.iter()
                .filter(|r| r.get("role").and_then(Value::as_str) != Some("CC"))
                .map(|r| {
                    let text = |key: &str| {
                        r.get(key)
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned()
                    };
                    let name = Some(text("name"))
                        .filter(|n| !n.is_empty())
                        .unwrap_or_else(|| text("email"));
                    Step {
                        recipient: r.get("id").and_then(Value::as_i64).unwrap_or_default(),
                        name,
                        opened: text("readStatus") == "OPENED",
                        signed: text("signingStatus") == "SIGNED",
                        declined: text("signingStatus") == "REJECTED",
                        reason: Some(text("rejectionReason")).filter(|r| !r.is_empty()),
                        role: text("role"),
                    }
                })
                .collect()
        })
}

/// What the sender hears about one recipient, given what the server heard before.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum News {
    Viewed,
    Signed,
    Declined,
}

pub(crate) fn news(before: (bool, bool, bool), step: &Step) -> Vec<News> {
    let (opened, signed, declined) = before;
    let mut out = Vec::new();
    if step.opened && !opened && !step.signed && !step.declined {
        out.push(News::Viewed);
    }
    if step.signed && !signed {
        out.push(News::Signed);
    }
    if step.declined && !declined {
        out.push(News::Declined);
    }
    out
}

/// The notification for `news` of `step` on document `title`.
pub(crate) fn notification(news: News, step: &Step, title: &str, document: i64) -> Notification {
    let verb = match (news, step.role.as_str()) {
        (News::Viewed, _) => "opened",
        (News::Signed, "APPROVER") => "approved",
        (News::Signed, "VIEWER") => "viewed",
        (News::Signed, _) => "signed",
        (News::Declined, _) => "declined",
    };
    let body = match (news, &step.reason) {
        (News::Declined, Some(reason)) => format!("{} {verb} {title}: {reason}", step.name),
        _ => format!("{} {verb} {title}", step.name),
    };
    let mut note = Notification::new(
        NotifyKind::Module,
        format!("{} {verb}", step.name),
        body,
        format!("/sign/documents/{document}"),
    );
    note.subtitle = Some(title.to_owned());
    note.thread = Some(format!("sign.{document}"));
    note.data = json!({"module": ID, "document_id": document.to_string(), "recipient_id": step.recipient.to_string()});
    note
}

fn completed(title: &str, document: i64) -> Notification {
    let mut note = Notification::new(
        NotifyKind::Module,
        "Signed by everyone",
        format!("{title} is complete; the signed PDF is in Sign"),
        format!("/sign/documents/{document}"),
    );
    note.subtitle = Some(title.to_owned());
    note.thread = Some(format!("sign.{document}"));
    note.data = json!({"module": ID, "document_id": document.to_string()});
    note
}

/// Checks the engine's secret header.
pub(crate) fn authentic(headers: &HeaderMap, secret: &str) -> bool {
    headers
        .get(SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|given| {
            // Comparing digests keeps the time taken independent of how much of the secret matches.
            !secret.is_empty()
                && digest(&SHA256, given.as_bytes()).as_ref()
                    == digest(&SHA256, secret.as_bytes()).as_ref()
        })
}

/// `POST /api/v1/sign/hooks`: the engine's webhook. Not an operation: only the engine calls it.
async fn receive(
    State(app): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    let secret = omz_services::secret(&app, ID, HOOK_SECRET)
        .await?
        .unwrap_or_default();
    if !authentic(&headers, &secret) {
        return Err(Error::Unauthorized);
    }
    let hook: Value = serde_json::from_slice(&body)?;
    let event = hook
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let document = hook.get("payload").cloned().unwrap_or(Value::Null);
    if let Err(error) = handle(&app, &event, &document).await {
        warn!(%error, %event, "cannot handle a signing webhook");
    }
    Ok((StatusCode::OK, Json(json!({"ok": true}))))
}

async fn handle(app: &AppState, event: &str, document: &Value) -> Result<()> {
    let id = document
        .get("id")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let team = document
        .get("teamId")
        .and_then(Value::as_i64)
        .unwrap_or_default();
    let Some(owner) = people::owner_of_team(app, team).await? else {
        return Ok(());
    };
    let title = document
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let pool = app.db()?.pool();
    for step in steps(document) {
        let before = sqlx::query(
            "INSERT INTO omz.sign_seen (document_id, recipient_id) VALUES ($1, $2) \
             ON CONFLICT (document_id, recipient_id) DO UPDATE SET document_id = EXCLUDED.document_id \
             RETURNING opened, signed, declined",
        )
        .bind(id)
        .bind(step.recipient)
        .fetch_one(pool)
        .await?;
        let before = (
            before.try_get::<bool, _>("opened")?,
            before.try_get::<bool, _>("signed")?,
            before.try_get::<bool, _>("declined")?,
        );
        let fresh = news(before, &step);
        if fresh.is_empty() {
            continue;
        }
        sqlx::query(
            "UPDATE omz.sign_seen SET opened = opened OR $3, signed = signed OR $4, declined = declined OR $5 \
             WHERE document_id = $1 AND recipient_id = $2",
        )
        .bind(id)
        .bind(step.recipient)
        .bind(step.opened)
        .bind(step.signed)
        .bind(step.declined)
        .execute(pool)
        .await?;
        for item in fresh {
            send(app, owner, notification(item, &step, &title, id)).await;
            let kind = match item {
                News::Viewed => "document.viewed",
                News::Signed => "document.signed",
                News::Declined => "document.declined",
            };
            live::publish(Change {
                kind,
                document_id: id.to_string(),
                recipient_id: Some(step.recipient.to_string()),
                actor_name: Some(step.name.clone()),
                owner,
            });
        }
    }
    let status = document
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if event == "DOCUMENT_COMPLETED" || status == "COMPLETED" {
        finish(app, owner, id, &title, document).await?;
    }
    Ok(())
}

/// Once per document: tells the sender, keeps the signed PDF and certificate, updates their screens.
async fn finish(app: &AppState, owner: Uuid, id: i64, title: &str, document: &Value) -> Result<()> {
    let first = sqlx::query("INSERT INTO omz.sign_events (id) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(format!("completed.{id}"))
        .execute(app.db()?.pool())
        .await?
        .rows_affected()
        == 1;
    if !first {
        return Ok(());
    }
    send(app, owner, completed(title, id)).await;
    live::publish(Change {
        kind: "document.completed",
        document_id: id.to_string(),
        recipient_id: None,
        actor_name: None,
        owner,
    });
    let state = engine::load(app).await?;
    let Some(base) = state.base() else {
        return Ok(());
    };
    let account = people::ensure(app, owner).await?;
    let caller = Caller {
        person: owner,
        engine: account.client(app, &base),
        account,
        public_url: state.public_url,
    };
    let full = fetch(&caller, id)
        .await
        .unwrap_or_else(|_gone| document.clone());
    if id_text(&full, "id").is_empty() {
        return Ok(());
    }
    if let Err(error) = files::keep(app, &caller, &full).await {
        warn!(%error, document = id, "cannot keep the signed PDF yet; it is kept on first download");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderMap;
    use serde_json::json;

    use super::{News, authentic, news, notification, steps};

    fn webhook() -> serde_json::Value {
        json!({"id": 7, "title": "NDA", "teamId": 3, "status": "PENDING", "recipients": [
            {"id": 1, "name": "Bob", "email": "bob@example.net", "role": "SIGNER", "readStatus": "OPENED", "signingStatus": "SIGNED"},
            {"id": 2, "name": "", "email": "cy@example.net", "role": "APPROVER", "readStatus": "OPENED", "signingStatus": "NOT_SIGNED"},
            {"id": 3, "name": "Dee", "email": "dee@example.net", "role": "SIGNER", "readStatus": "OPENED",
             "signingStatus": "REJECTED", "rejectionReason": "Wrong amount"},
            {"id": 4, "name": "Eve", "email": "eve@example.net", "role": "CC", "readStatus": "NOT_OPENED", "signingStatus": "SIGNED"}
        ]})
    }

    #[test]
    fn each_step_is_news_once() {
        let all = steps(&webhook());
        assert_eq!(all.len(), 3, "the copy is no news");
        assert_eq!(all[1].name, "cy@example.net");
        assert_eq!(news((false, false, false), &all[0]), [News::Signed]);
        assert_eq!(news((true, true, false), &all[0]), []);
        assert_eq!(news((false, false, false), &all[1]), [News::Viewed]);
        assert_eq!(news((true, false, false), &all[1]), []);
        assert_eq!(news((true, false, false), &all[2]), [News::Declined]);
    }

    #[test]
    fn notifications_say_who_did_what_and_open_the_document() {
        let all = steps(&webhook());
        let signed = notification(News::Signed, &all[0], "NDA", 7);
        assert_eq!(signed.title, "Bob signed");
        assert_eq!(signed.url, "/sign/documents/7");
        let declined = notification(News::Declined, &all[2], "NDA", 7);
        assert_eq!(declined.body, "Dee declined NDA: Wrong amount");
        let mut approver = all[1].clone();
        approver.role = "APPROVER".to_owned();
        assert_eq!(
            notification(News::Signed, &approver, "NDA", 7).title,
            "cy@example.net approved"
        );
    }

    #[test]
    fn only_the_engines_secret_gets_in() {
        let mut headers = HeaderMap::new();
        assert!(!authentic(&headers, "s3cret"));
        headers.insert("x-documenso-secret", "wrong".parse().unwrap());
        assert!(!authentic(&headers, "s3cret"));
        headers.insert("x-documenso-secret", "s3cret".parse().unwrap());
        assert!(authentic(&headers, "s3cret"));
        assert!(!authentic(&headers, ""), "no secret, no entry");
    }
}
