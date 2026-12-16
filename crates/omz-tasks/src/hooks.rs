//! Engine events. Every project sends its task events to `POST /api/v1/tasks/hooks/kaneo`, signed
//! with the module's webhook secret, and the module turns them into notifications: the assignee hears
//! about assignments, status changes and comments, and mentioned people about their mentions.
//! Nobody is told about what they did themselves.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use omz_core::config::RuntimeKind;
use omz_core::{AppState, Error, Result, settings};
use omz_identity::PUBLIC_URL_SETTING;
use omz_notify::{Kind, Notification};
use ring::hmac;
use serde_json::{Value, json};
use tracing::debug;
use uuid::Uuid;

use crate::bridge::{self, Bridge};
use crate::kaneo::Call;
use crate::model::{Directory, Task, items, maybe_text, task_ref, text};
use crate::{ID, mentions, people};

/// Where the engine sends events, under the server's root.
pub(crate) const PATH: &str = "/api/v1/tasks/hooks/kaneo";
/// Overrides the URL the engine sends events to, for engines that reach the server another way.
pub(crate) const URL_SETTING: &str = "tasks.hook_url";
/// The module secret the engine signs events with.
pub(crate) const SECRET: &str = "WEBHOOK_SECRET";
const SIGNATURE_HEADER: &str = "x-kaneo-signature";

/// The URL the engine reaches the server's webhook at.
pub(crate) async fn url(state: &AppState) -> Result<String> {
    let set: Option<String> = settings::get(state.db()?.pool(), URL_SETTING).await?;
    if let Some(url) = set {
        return Ok(url);
    }
    let root = match state.config().runtime.kind {
        RuntimeKind::Podman => omz_services::INTERNAL_URL.to_owned(),
        RuntimeKind::K3s => public_url(state).await?,
    };
    Ok(format!("{root}{PATH}"))
}

/// The server's public URL, which a K3s pod reaches the server at.
async fn public_url(state: &AppState) -> Result<String> {
    let stored: Option<String> = settings::get(state.db()?.pool(), PUBLIC_URL_SETTING).await?;
    let url = stored
        .or_else(|| {
            state
                .config()
                .domain
                .as_ref()
                .map(|domain| format!("https://{domain}"))
        })
        .ok_or_else(|| {
            bridge::not_set_up(
                "on K3s the task engine sends events to the public URL, and there is none yet",
            )
        })?;
    Ok(url.trim_end_matches('/').to_owned())
}

/// Points every project's events at the server.
pub(crate) async fn reconcile(state: &AppState, bridge: &Bridge) -> Result<()> {
    let projects = bridge
        .admin(
            state,
            &Call::get(&["project"]).query("workspaceId", bridge.workspace.as_str()),
        )
        .await?;
    let url = url(state).await?;
    for project in items(&projects) {
        let id = text(project, "id");
        if !id.is_empty() {
            register(state, bridge, &id, &url).await?;
        }
    }
    Ok(())
}

/// Points project `id`'s events at `url`, unless they already go there.
pub(crate) async fn register(state: &AppState, bridge: &Bridge, id: &str, url: &str) -> Result<()> {
    let pool = state.db()?.pool();
    let current: Option<String> =
        sqlx::query_scalar("SELECT url FROM omz.tasks_hooks WHERE project_id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?;
    if current.as_deref() == Some(url) {
        return Ok(());
    }
    let secret = omz_services::ensure_secret(state, ID, SECRET).await?;
    bridge
        .admin(
            state,
            &Call::post(
                &["generic-webhook-integration", "project", id],
                json!({
                    "webhookUrl": url,
                    "secret": secret,
                    "events": {
                        "taskCreated": true,
                        "taskStatusChanged": true,
                        "taskCommentCreated": true,
                        "taskAssigneeChanged": true,
                    },
                }),
            )
            .what("project"),
        )
        .await?;
    sqlx::query(
        "INSERT INTO omz.tasks_hooks (project_id, url) VALUES ($1, $2) \
         ON CONFLICT (project_id) DO UPDATE SET url = excluded.url, registered_at = now()",
    )
    .bind(id)
    .bind(url)
    .execute(pool)
    .await?;
    Ok(())
}

/// Whether `signature` is the hex HMAC-SHA256 of `body` under `secret`.
pub(crate) fn signed(secret: &str, body: &[u8], signature: &str) -> bool {
    let Ok(tag) = hex::decode(signature.trim()) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::verify(&key, body, &tag).is_ok()
}

/// Takes one signed event from the engine. Not in the API document: only the engine calls it.
pub(crate) async fn receive(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    match take(&state, &headers, &body).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => error.into_response(),
    }
}

async fn take(state: &AppState, headers: &HeaderMap, body: &[u8]) -> Result<()> {
    let secret = omz_services::secret(state, ID, SECRET)
        .await?
        .ok_or(Error::Unauthorized)?;
    let signature = headers
        .get(SIGNATURE_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !signed(&secret, body, signature) {
        return Err(Error::Unauthorized);
    }
    let event: Value = serde_json::from_slice(body)?;
    let bridge = bridge::connect(state).await?;
    let directory = people::directory(state).await?;
    let task_id = text(event.get("task").unwrap_or(&Value::Null), "id");
    let project_id = text(event.get("project").unwrap_or(&Value::Null), "id");
    let task = bridge
        .admin(state, &Call::get(&["task", &task_id]).what("task"))
        .await
        .unwrap_or_default();
    let project = bridge
        .admin(state, &Call::get(&["project", &project_id]).what("project"))
        .await
        .unwrap_or_default();
    let about = About::of(&event, &task, &text(&project, "slug"), &directory);
    for (person, notification) in notices(&about, &directory) {
        omz_notify::send(state, person, notification).await;
    }
    Ok(())
}

/// The people `new` mentions that `old` did not, both OMZ text.
fn newly_mentioned(old: &str, new: &str) -> Vec<Uuid> {
    let before = mentions::people(old);
    mentions::people(new)
        .into_iter()
        .filter(|person| !before.contains(person))
        .collect()
}

/// Tells the people a task's description newly mentions, now that `actor` saved it over `old`, the
/// description before as OMZ text. The engine's events do not carry the description before.
pub(crate) async fn mentioned_anew(state: &AppState, actor: Uuid, task: &Task, old: &str) {
    let mentioned = newly_mentioned(old, &task.description);
    if mentioned.is_empty() {
        return;
    }
    let directory = match people::directory(state).await {
        Ok(directory) => directory,
        Err(error) => {
            debug!(%error, "no directory to tell mentioned people with");
            return;
        }
    };
    let about = About {
        event: "task.description_changed".to_owned(),
        task_id: task.id.clone(),
        project_id: task.project_id.clone(),
        reference: task.reference.clone(),
        title: task.title.clone(),
        status: task.status.clone(),
        actor: Some(actor),
        actor_name: omz_notify::name_of(state, actor).await,
        assignee: None,
        text: task.description.clone(),
        mentioned,
    };
    for (person, notification) in notices(&about, &directory) {
        omz_notify::send(state, person, notification).await;
    }
}

/// What an event is about, read from it and the task it names.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct About {
    event: String,
    task_id: String,
    project_id: String,
    reference: String,
    title: String,
    status: String,
    actor: Option<Uuid>,
    actor_name: String,
    assignee: Option<Uuid>,
    /// The comment or description text, as OMZ text.
    text: String,
    mentioned: Vec<Uuid>,
}

impl About {
    pub(crate) fn of(
        event: &Value,
        task: &Value,
        project_key: &str,
        directory: &Directory,
    ) -> Self {
        let null = Value::Null;
        let field = |name: &str| event.get(name).unwrap_or(&null);
        let data = field("data");
        let engine_text = maybe_text(data, "comment")
            .or_else(|| maybe_text(data, "description"))
            .unwrap_or_default();
        let mentioned = mentions::engine_users(&engine_text)
            .iter()
            .filter_map(|user| directory.person(user))
            .collect();
        let assignee = maybe_text(data, "newAssigneeId")
            .or_else(|| maybe_text(task, "assigneeId"))
            .and_then(|user| directory.person(&user));
        let number = field("task")
            .get("number")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        Self {
            event: text(event, "event"),
            task_id: text(field("task"), "id"),
            project_id: text(field("project"), "id"),
            reference: task_ref(project_key, number),
            title: text(field("task"), "title"),
            status: maybe_text(field("task"), "statusName")
                .or_else(|| maybe_text(data, "newStatus"))
                .unwrap_or_default(),
            actor: directory.person(&text(field("actor"), "id")),
            actor_name: maybe_text(field("actor"), "name").unwrap_or_else(|| "Someone".to_owned()),
            assignee,
            text: quoted(&directory.to_omz(&engine_text)),
            mentioned,
        }
    }
}

/// The comment of a `**Name** commented:\n> text` event body.
fn quoted(text: &str) -> String {
    text.split_once(":\n> ")
        .filter(|(head, _)| head.starts_with("**"))
        .map_or(text, |(_, said)| said)
        .replace("\n> ", "\n")
}

/// Who hears about the event, and what they read.
pub(crate) fn notices(about: &About, directory: &Directory) -> Vec<(Uuid, Notification)> {
    let who = &about.actor_name;
    let reference = &about.reference;
    let mut told: Vec<Uuid> = about.actor.into_iter().collect();
    let mut out = Vec::new();
    let mut tell = |person: Uuid, title: String, body: String| {
        if told.contains(&person) {
            return;
        }
        told.push(person);
        out.push((person, notification(about, title, body)));
    };
    let mentioning = match about.event.as_str() {
        "task.comment_created" => Some(format!("{who} mentioned you on {reference}")),
        "task.created" | "task.description_changed" => {
            Some(format!("{who} mentioned you in {reference}"))
        }
        _ => None,
    };
    if let Some(title) = mentioning {
        for person in &about.mentioned {
            tell(*person, title.clone(), plain(&about.text, directory));
        }
    }
    let assigned = match about.event.as_str() {
        "task.created" | "task.assignee_changed" => Some((
            format!("{who} assigned you {reference}"),
            about.title.clone(),
        )),
        "task.status_changed" => Some((
            format!("{who} moved {reference} to {}", about.status),
            about.title.clone(),
        )),
        "task.comment_created" => Some((
            format!("{who} commented on {reference}"),
            plain(&about.text, directory),
        )),
        _ => None,
    };
    if let (Some((title, body)), Some(assignee)) = (assigned, about.assignee) {
        tell(assignee, title, body);
    }
    out
}

/// Text for a banner: mentions as `@Name`.
fn plain(text: &str, directory: &Directory) -> String {
    mentions::to_omz(&directory.to_engine(text), |_| None)
}

fn notification(about: &About, title: String, body: String) -> Notification {
    let mut notification = Notification::new(
        Kind::Module,
        title,
        body,
        format!("/tasks/{}", about.task_id),
    );
    notification.subtitle = Some(about.title.clone()).filter(|title| !title.is_empty());
    notification.actor = about.actor;
    notification.thread = Some(format!("tasks:{}", about.task_id));
    notification.data = json!({
        "module": ID,
        "event": about.event,
        "task_id": about.task_id,
        "project_id": about.project_id,
        "task_ref": about.reference,
    });
    debug!(event = %about.event, "a task notice");
    notification
}

#[cfg(test)]
mod tests {
    use ring::hmac::{HMAC_SHA256, Key, sign};
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{About, newly_mentioned, notices, quoted, signed};
    use crate::mentions::span;
    use crate::model::Directory;

    const ADA: Uuid = Uuid::from_u128(0xada);
    const BOB: Uuid = Uuid::from_u128(0xb0b);
    const CY: Uuid = Uuid::from_u128(0xc1);

    fn directory() -> Directory {
        Directory::new([
            (ADA, "kAda".to_owned()),
            (BOB, "kBob".to_owned()),
            (CY, "kCy".to_owned()),
        ])
    }

    #[test]
    fn signatures_are_the_hex_hmac_of_the_body() {
        let body = br#"{"event":"task.created"}"#;
        let good = "2b6a16c5bc0e5d6b8cf5a8ab0d6b8cd8b0e8a3f0b9ad5d8cd1e5e1e7b1d4f3a1";
        assert!(!signed("s3cret", body, good), "a made-up tag");
        let key = Key::new(HMAC_SHA256, b"s3cret");
        let tag = hex::encode(sign(&key, body));
        assert!(signed("s3cret", body, &tag));
        assert!(signed("s3cret", body, &format!(" {tag} ")));
        assert!(!signed("other", body, &tag));
        assert!(!signed("s3cret", b"{}", &tag));
        assert!(!signed("s3cret", body, "not hex"));
        assert!(!signed("s3cret", body, ""));
    }

    fn event(name: &str, actor: &str, data: &Value) -> Value {
        json!({
            "event": name,
            "project": {"id": "p1", "name": "Launch"},
            "task": {"id": "t1", "number": 4, "title": "Ship it", "statusName": "Done"},
            "actor": {"id": actor, "name": "Ada Lovelace"},
            "data": data,
        })
    }

    #[test]
    fn events_are_read_with_people_as_omz_ids() {
        let comment = format!(
            "**Ada Lovelace** commented:\n> hi {}\n> second",
            span("Bob", "kBob")
        );
        let about = About::of(
            &event("task.comment_created", "kAda", &json!({"comment": comment})),
            &json!({"assigneeId": "kCy"}),
            "LAU",
            &directory(),
        );
        assert_eq!(about.reference, "LAU-4");
        assert_eq!((about.actor, about.assignee), (Some(ADA), Some(CY)));
        assert_eq!(about.mentioned, [BOB]);
        assert_eq!(about.text, format!("hi @[Bob](person:{BOB})\nsecond"));
        assert_eq!(
            (about.task_id.as_str(), about.project_id.as_str()),
            ("t1", "p1")
        );
        assert_eq!(
            (about.title.as_str(), about.status.as_str()),
            ("Ship it", "Done")
        );
        let moved = About::of(
            &event(
                "task.assignee_changed",
                "kSys",
                &json!({"newAssigneeId": "kBob"}),
            ),
            &json!({"assigneeId": "kCy"}),
            "LAU",
            &directory(),
        );
        assert_eq!((moved.actor, moved.assignee), (None, Some(BOB)));
        assert_eq!(moved.text, "");
        let made = About::of(
            &json!({"event": "task.created", "data": {"description": span("Cy", "kCy"), "newStatus": "to-do"}}),
            &json!({}),
            "X",
            &directory(),
        );
        assert_eq!(
            (made.mentioned.as_slice(), made.actor_name.as_str()),
            ([CY].as_slice(), "Someone")
        );
        assert_eq!(made.status, "to-do");
        assert_eq!(quoted("plain\n> text"), "plain\ntext");
    }

    #[test]
    fn only_people_the_old_text_left_out_are_newly_mentioned() {
        let old = format!("@[Bob](person:{BOB})");
        let new = format!("@[Cy](person:{CY}) and @[Bob](person:{BOB}) @[Ada](person:{ADA})");
        assert_eq!(newly_mentioned(&old, &new), [CY, ADA]);
        assert_eq!(newly_mentioned(&new, &old).len(), 0);
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        reason = "one walk through every kind of event"
    )]
    fn notices_skip_the_actor_and_tell_each_person_once() {
        let directory = directory();
        let mut about = About::of(
            &event(
                "task.comment_created",
                "kAda",
                &json!({"comment": format!("**A** commented:\n> {} {}", span("Bob", "kBob"), span("Ada", "kAda"))}),
            ),
            &json!({"assigneeId": "kBob"}),
            "LAU",
            &directory,
        );
        let told = notices(&about, &directory);
        assert_eq!(told.len(), 1, "{told:?}");
        let (person, notice) = told.first().unwrap();
        assert_eq!(*person, BOB);
        assert_eq!(notice.title, "Ada Lovelace mentioned you on LAU-4");
        assert_eq!(notice.body, "@Bob @Ada");
        assert_eq!(notice.subtitle.as_deref(), Some("Ship it"));
        assert_eq!(notice.url, "/tasks/t1");
        assert_eq!(notice.thread.as_deref(), Some("tasks:t1"));
        assert_eq!(notice.actor, Some(ADA));
        assert_eq!(notice.data["task_ref"], "LAU-4");
        assert_eq!(notice.data["module"], "tasks");
        about.assignee = Some(CY);
        let titles: Vec<(Uuid, String)> = notices(&about, &directory)
            .into_iter()
            .map(|(person, notice)| (person, notice.title))
            .collect();
        assert_eq!(
            titles,
            [
                (BOB, "Ada Lovelace mentioned you on LAU-4".to_owned()),
                (CY, "Ada Lovelace commented on LAU-4".to_owned())
            ]
        );
        for (name, title) in [
            ("task.assignee_changed", "Ada Lovelace assigned you LAU-4"),
            ("task.created", "Ada Lovelace assigned you LAU-4"),
            ("task.status_changed", "Ada Lovelace moved LAU-4 to Done"),
        ] {
            about.event = name.to_owned();
            about.mentioned.clear();
            let told = notices(&about, &directory);
            let (person, notice) = told.first().unwrap();
            assert_eq!((*person, notice.title.as_str()), (CY, title));
            assert_eq!(notice.body, "Ship it");
        }
        about.event = "task.deleted".to_owned();
        assert_eq!(notices(&about, &directory).len(), 0);
        about.event = "task.status_changed".to_owned();
        about.assignee = Some(ADA);
        assert_eq!(
            notices(&about, &directory).len(),
            0,
            "no notice for your own change"
        );
        about.title.clear();
        about.assignee = Some(BOB);
        let told = notices(&about, &directory);
        assert_eq!(told.first().unwrap().1.subtitle, None);
    }
}
