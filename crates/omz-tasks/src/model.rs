//! What the `tasks.*` operations answer, made from the engine's JSON.
//! People are OMZ person ids, and text carries OMZ mention markup.
//! The engine's own user ids never leave this crate.

use std::collections::{BTreeSet, HashMap};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::spans;

/// Who is who: OMZ people and the engine users made for them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Directory {
    people: HashMap<String, Uuid>,
    users: HashMap<Uuid, String>,
}

impl Directory {
    pub(crate) fn new(pairs: impl IntoIterator<Item = (Uuid, String)>) -> Self {
        let mut directory = Self::default();
        for (person, user) in pairs {
            directory.people.insert(user.clone(), person);
            directory.users.insert(person, user);
        }
        directory
    }

    /// The person an engine user stands for.
    pub(crate) fn person(&self, user: &str) -> Option<Uuid> {
        self.people.get(user).copied()
    }

    /// The engine user of a person.
    pub(crate) fn user(&self, person: Uuid) -> Option<&str> {
        self.users.get(&person).map(String::as_str)
    }

    /// Engine text as OMZ text.
    pub(crate) fn to_omz(&self, text: &str) -> String {
        spans::to_omz(text, |user| self.person(user))
    }

    /// OMZ text as engine text.
    pub(crate) fn to_engine(&self, text: &str) -> String {
        spans::to_engine(text, |person| self.user(person).map(str::to_owned))
    }

    fn person_at(&self, value: &Value, field: &str) -> Option<Uuid> {
        value
            .get(field)
            .and_then(Value::as_str)
            .and_then(|user| self.person(user))
    }
}

/// How urgent a task is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Priority {
    #[default]
    NoPriority,
    Low,
    Medium,
    High,
    Urgent,
}

impl Priority {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NoPriority => "no-priority",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Urgent => "urgent",
        }
    }

    fn of(text: &str) -> Self {
        [Self::Low, Self::Medium, Self::High, Self::Urgent]
            .into_iter()
            .find(|priority| priority.as_str() == text)
            .unwrap_or_default()
    }
}

/// A project: a board of tasks with its own key and statuses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Project {
    pub id: String,
    /// Short upper-case key that prefixes its task refs, such as `LAU` in `LAU-2`.
    pub key: String,
    pub name: String,
    /// An icon name, such as `Layout`.
    pub icon: String,
    pub description: String,
    pub archived: bool,
    pub created_at: String,
}

/// A status a task can be in: a column of its project's board.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Status {
    /// What `status` fields hold, such as `in-progress`.
    pub id: String,
    pub name: String,
    pub position: i64,
    /// Tasks here are done.
    pub is_final: bool,
}

/// A label on a task, or one of the labels people pick from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Label {
    pub id: String,
    pub name: String,
    /// A `#rrggbb` colour.
    pub color: String,
    /// How many tasks carry it; only in `tasks.labels` and on label writes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_count: Option<usize>,
}

/// A link from a task to something outside it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Link {
    pub id: String,
    pub url: String,
    pub title: String,
}

/// A task.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Task {
    pub id: String,
    /// The project key and number, such as `LAU-2`; every `{task}` path parameter takes it in place of the id.
    #[serde(rename = "ref")]
    pub reference: String,
    pub number: i64,
    pub project_id: String,
    pub title: String,
    /// Text with mentions written `@[Name](person:<uuid>)`.
    pub description: String,
    /// A status id of the project, such as `to-do`.
    pub status: String,
    pub priority: Priority,
    /// The person the task is assigned to.
    pub assignee_id: Option<Uuid>,
    /// The person who created it.
    pub creator_id: Option<Uuid>,
    /// `YYYY-MM-DD`.
    pub start_date: Option<String>,
    /// `YYYY-MM-DD`.
    pub due_date: Option<String>,
    pub labels: Vec<Label>,
    pub links: Vec<Link>,
    /// Order within its status.
    pub position: f64,
    pub created_at: String,
    /// When it last changed, as far as the engine tells: `created_at` when it does not.
    pub updated_at: String,
}

/// A comment on a task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Comment {
    pub id: String,
    pub task_id: String,
    pub author_id: Option<Uuid>,
    /// Text with mentions written `@[Name](person:<uuid>)`.
    pub body: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Something that happened to a task, newest first.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Activity {
    pub id: String,
    pub task_id: String,
    /// `created`, `comment`, `status_changed`, `title_changed`, `assignee_changed`, ...
    pub kind: String,
    pub actor_id: Option<Uuid>,
    /// A comment's text, for `comment`.
    pub body: Option<String>,
    /// What changed, such as `{"oldStatus": "to-do", "newStatus": "done"}`.
    #[schema(value_type = Object)]
    pub data: Value,
    pub created_at: String,
}

/// A task found by `tasks.search`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Hit {
    pub id: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub title: String,
    pub project_id: String,
    pub status: String,
    pub priority: Priority,
}

pub(crate) fn text(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

pub(crate) fn maybe_text(value: &Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn int(value: &Value, field: &str) -> i64 {
    value.get(field).and_then(Value::as_i64).unwrap_or_default()
}

/// The items of a JSON array, or none.
pub(crate) fn items(value: &Value) -> &[Value] {
    value.as_array().map_or_default(Vec::as_slice)
}

/// `<KEY>-<number>`.
pub(crate) fn task_ref(project_key: &str, number: i64) -> String {
    format!("{project_key}-{number}")
}

/// The `YYYY-MM-DD` of an engine timestamp such as `2027-01-05T00:00:00.000Z`.
pub(crate) fn day(value: &Value, field: &str) -> Option<String> {
    maybe_text(value, field).and_then(|at| at.get(..10).map(str::to_owned))
}

/// The engine timestamp of a `YYYY-MM-DD` day, which must be a real date.
pub(crate) fn timestamp(day: &str) -> Option<String> {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")
        .ok()
        .filter(|_| day.len() == 10)
        .map(|date| format!("{}T00:00:00.000Z", date.format("%Y-%m-%d")))
}

/// Whether `text` looks like a task ref, such as `LAU-2`, rather than a task id.
pub(crate) fn is_task_ref(text: &str) -> bool {
    text.rsplit_once('-').is_some_and(|(key, number)| {
        !key.is_empty()
            && key.chars().all(|c| c.is_ascii_alphanumeric())
            && !number.is_empty()
            && number.chars().all(|c| c.is_ascii_digit())
    })
}

pub(crate) fn project(value: &Value) -> Project {
    Project {
        id: text(value, "id"),
        key: text(value, "slug"),
        name: text(value, "name"),
        icon: text(value, "icon"),
        description: text(value, "description"),
        archived: value.get("archivedAt").is_some_and(|at| !at.is_null()),
        created_at: text(value, "createdAt"),
    }
}

pub(crate) fn status(value: &Value) -> Status {
    Status {
        id: text(value, "slug"),
        name: text(value, "name"),
        position: int(value, "position"),
        is_final: value
            .get("isFinal")
            .and_then(Value::as_bool)
            .unwrap_or_default(),
    }
}

pub(crate) fn label(value: &Value) -> Label {
    Label {
        id: text(value, "id"),
        name: text(value, "name"),
        color: text(value, "color"),
        task_count: None,
    }
}

/// The engine keeps a copy of a label on each task that carries it.
fn is_copy(label: &Value) -> bool {
    label.get("taskId").is_some_and(|task| !task.is_null())
}

/// The labels people pick from in an engine workspace list, each with how many tasks carry it.
pub(crate) fn workspace_labels(all: &[Value]) -> Vec<Label> {
    all.iter()
        .filter(|raw| !is_copy(raw))
        .map(|raw| {
            let mut found = label(raw);
            let tasks: BTreeSet<String> = all
                .iter()
                .filter(|copy| is_copy(copy) && text(copy, "name") == found.name)
                .map(|copy| text(copy, "taskId"))
                .collect();
            found.task_count = Some(tasks.len());
            found
        })
        .collect()
}

/// The ids of the task copies of label `name` that are not yet `wanted` (a name and colour).
pub(crate) fn stale_copies(all: &[Value], name: &str, wanted: Option<(&str, &str)>) -> Vec<String> {
    all.iter()
        .filter(|copy| is_copy(copy) && text(copy, "name") == name)
        .filter(|copy| {
            wanted.is_none_or(|(name, color)| {
                text(copy, "name") != name || !text(copy, "color").eq_ignore_ascii_case(color)
            })
        })
        .map(|copy| text(copy, "id"))
        .collect()
}

pub(crate) fn link(value: &Value) -> Link {
    Link {
        id: text(value, "id"),
        url: text(value, "url"),
        title: text(value, "title"),
    }
}

/// A task from the engine; `project_key` makes its ref.
pub(crate) fn task(value: &Value, project_key: &str, directory: &Directory) -> Task {
    let number = int(value, "number");
    let created_at = text(value, "createdAt");
    Task {
        id: text(value, "id"),
        reference: task_ref(project_key, number),
        number,
        project_id: text(value, "projectId"),
        title: text(value, "title"),
        description: directory.to_omz(&text(value, "description")),
        status: text(value, "status"),
        priority: Priority::of(&text(value, "priority")),
        assignee_id: directory.person_at(value, "assigneeId"),
        // The engine's `userId` is the assignee; it keeps no creator (see `creator`).
        creator_id: None,
        start_date: day(value, "startDate"),
        due_date: day(value, "dueDate"),
        labels: value
            .get("labels")
            .map_or_default(|labels| items(labels).iter().map(label).collect()),
        links: value
            .get("externalLinks")
            .map_or_default(|links| items(links).iter().map(link).collect()),
        position: value
            .get("position")
            .and_then(Value::as_f64)
            .unwrap_or_default(),
        updated_at: maybe_text(value, "updatedAt").unwrap_or_else(|| created_at.clone()),
        created_at,
    }
}

pub(crate) fn comment(value: &Value, directory: &Directory) -> Comment {
    Comment {
        id: text(value, "id"),
        task_id: text(value, "taskId"),
        author_id: directory.person_at(value, "userId"),
        body: directory.to_omz(&text(value, "content")),
        created_at: text(value, "createdAt"),
        updated_at: text(value, "updatedAt"),
    }
}

pub(crate) fn activity(value: &Value, directory: &Directory) -> Activity {
    Activity {
        id: text(value, "id"),
        task_id: text(value, "taskId"),
        kind: text(value, "type"),
        actor_id: directory.person_at(value, "userId"),
        body: maybe_text(value, "content").map(|body| directory.to_omz(&body)),
        data: value
            .get("eventData")
            .filter(|data| !data.is_null())
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new())),
        created_at: text(value, "createdAt"),
    }
}

/// Who made a task: the engine keeps no creator, so the person of the first entry in its history.
pub(crate) fn creator(history: &Value, directory: &Directory) -> Option<Uuid> {
    items(history)
        .iter()
        .map(|raw| activity(raw, directory))
        .min_by(|a, b| a.created_at.cmp(&b.created_at))
        .and_then(|first| first.actor_id)
}

pub(crate) fn hit(value: &Value) -> Hit {
    Hit {
        id: text(value, "id"),
        reference: task_ref(&text(value, "projectSlug"), int(value, "taskNumber")),
        title: text(value, "title"),
        project_id: text(value, "projectId"),
        status: text(value, "status"),
        priority: Priority::of(&text(value, "priority")),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{
        Directory, Priority, activity, comment, creator, day, hit, is_task_ref, items, label,
        maybe_text, project, stale_copies, status, task, timestamp, workspace_labels,
    };

    const ADA: Uuid = Uuid::from_u128(0xada);
    const BOB: Uuid = Uuid::from_u128(0xb0b);

    fn directory() -> Directory {
        Directory::new([(ADA, "kAda".to_owned()), (BOB, "kBob".to_owned())])
    }

    #[test]
    fn the_directory_maps_both_ways_and_rewrites_mentions() {
        let directory = directory();
        assert_eq!(directory.person("kBob"), Some(BOB));
        assert_eq!(directory.user(ADA), Some("kAda"));
        assert_eq!(directory.person("kZed"), None);
        assert_eq!(directory.user(Uuid::nil()), None);
        let omz = format!("hi @[Ada](person:{ADA})");
        let engine = directory.to_engine(&omz);
        assert!(engine.contains("data-id=\"kAda\""), "{engine}");
        assert_eq!(directory.to_omz(&engine), omz);
    }

    #[test]
    fn priorities_read_and_write_the_engine_words() {
        for (text, priority) in [
            ("no-priority", Priority::NoPriority),
            ("low", Priority::Low),
            ("medium", Priority::Medium),
            ("high", Priority::High),
            ("urgent", Priority::Urgent),
        ] {
            assert_eq!(Priority::of(text), priority);
            assert_eq!(priority.as_str(), text);
            assert_eq!(serde_json::to_value(priority).unwrap(), json!(text));
        }
        assert_eq!(Priority::of("asap"), Priority::NoPriority);
    }

    #[test]
    #[expect(clippy::cognitive_complexity, reason = "one task read field by field")]
    fn tasks_carry_people_keys_labels_and_links() {
        let value = json!({
            "id": "t1", "number": 7, "projectId": "p1", "title": "Ship",
            "description": "for <span data-type=\"kaneo-mention\" data-id=\"kAda\">@Ada</span>",
            "status": "in-progress", "priority": "high", "assigneeId": "kBob", "userId": "kAda",
            "startDate": "", "dueDate": "2027-01-05T00:00:00.000Z", "position": 2.5,
            "createdAt": "2026-12-16T08:47:21.162Z",
            "labels": [{"id": "l1", "name": "bug", "color": "#ff0000"}],
            "externalLinks": [{"id": "x1", "url": "https://example.com", "title": "Spec"}]
        });
        let made = task(&value, "LAU", &directory());
        assert_eq!(made.reference, "LAU-7");
        assert_eq!(serde_json::to_value(&made).unwrap()["ref"], "LAU-7");
        assert_eq!(made.number, 7);
        assert_eq!(made.project_id, "p1");
        assert_eq!(made.description, format!("for @[Ada](person:{ADA})"));
        assert_eq!(made.status, "in-progress");
        assert_eq!(made.priority, Priority::High);
        assert_eq!((made.assignee_id, made.creator_id), (Some(BOB), None));
        let history = json!([
            {"id": "a2", "type": "status_changed", "userId": "kBob", "createdAt": "2026-12-16T09:00:00.000Z"},
            {"id": "a1", "type": "create", "userId": "kAda", "createdAt": "2026-12-16T08:47:21.162Z"},
        ]);
        assert_eq!(creator(&history, &directory()), Some(ADA));
        assert_eq!(creator(&json!([]), &directory()), None);
        assert_eq!(made.start_date, None);
        assert_eq!(made.due_date.as_deref(), Some("2027-01-05"));
        assert_eq!(made.labels, [label(&value["labels"][0])]);
        assert_eq!(made.links.first().map(|l| l.title.as_str()), Some("Spec"));
        assert!((made.position - 2.5).abs() < f64::EPSILON);
        assert_eq!(made.created_at, "2026-12-16T08:47:21.162Z");
        assert_eq!(made.updated_at, made.created_at);
        let bare = task(
            &json!({"id": "t2", "assigneeId": "kZed", "updatedAt": "u"}),
            "X",
            &directory(),
        );
        assert_eq!(
            (bare.assignee_id, bare.labels.len(), bare.links.len()),
            (None, 0, 0)
        );
        assert_eq!(bare.updated_at, "u");
    }

    #[test]
    fn projects_statuses_comments_activity_and_hits() {
        let made = project(
            &json!({"id": "p", "slug": "LAU", "name": "Launch", "icon": "Layout",
            "description": null, "archivedAt": "2026-12-01T00:00:00Z", "createdAt": "c"}),
        );
        assert_eq!(
            (made.key.as_str(), made.description.as_str(), made.archived),
            ("LAU", "", true)
        );
        assert!(!project(&json!({"archivedAt": null})).archived);
        let column =
            status(&json!({"slug": "done", "name": "Done", "position": 3, "isFinal": true}));
        assert_eq!(
            (column.id.as_str(), column.position, column.is_final),
            ("done", 3, true)
        );
        let said = comment(
            &json!({"id": "c", "taskId": "t", "userId": "kBob", "content": "ok", "createdAt": "a", "updatedAt": "b"}),
            &directory(),
        );
        assert_eq!(
            (said.author_id, said.body.as_str(), said.updated_at.as_str()),
            (Some(BOB), "ok", "b")
        );
        let happened = activity(
            &json!({"id": "a", "taskId": "t", "type": "status_changed", "userId": "kAda",
                "content": null, "eventData": {"newStatus": "done"}, "createdAt": "d"}),
            &directory(),
        );
        assert_eq!(
            (happened.kind.as_str(), happened.actor_id, happened.body),
            ("status_changed", Some(ADA), None)
        );
        assert_eq!(happened.data, json!({"newStatus": "done"}));
        let quiet = activity(&json!({"eventData": null, "content": "hi"}), &directory());
        assert_eq!((quiet.data, quiet.body.as_deref()), (json!({}), Some("hi")));
        let found = hit(
            &json!({"id": "t", "projectSlug": "LAU", "taskNumber": 1, "title": "First",
            "projectId": "p", "status": "to-do", "priority": "medium"}),
        );
        assert_eq!(
            (found.reference.as_str(), found.priority),
            ("LAU-1", Priority::Medium)
        );
    }

    #[test]
    fn refs_are_told_from_ids_and_days_from_timestamps() {
        for reference in ["LAU-2", "A1-10"] {
            assert!(is_task_ref(reference), "{reference}");
        }
        for id in [
            "cf0m5n1t530k8sco3jamhclf",
            "-2",
            "LAU-",
            "LA U-2",
            "LAU-2a",
            "LAU_X-1x",
        ] {
            assert!(!is_task_ref(id), "{id}");
        }
        assert_eq!(
            day(&json!({"d": "2027-01-05T00:00:00.000Z"}), "d").as_deref(),
            Some("2027-01-05")
        );
        assert_eq!(day(&json!({"d": "short"}), "d"), None);
        assert_eq!(day(&json!({"d": null}), "d"), None);
        assert_eq!(
            timestamp("2027-01-05").as_deref(),
            Some("2027-01-05T00:00:00.000Z")
        );
        for bad in ["2027-02-30", "2027-1-5", "tomorrow", "2027-01-05T00:00:00Z"] {
            assert_eq!(timestamp(bad), None, "{bad}");
        }
        assert_eq!(items(&json!([1, 2])).len(), 2);
        assert_eq!(items(&Value::Null).len(), 0);
        assert_eq!(maybe_text(&json!({"a": ""}), "a"), None);
    }

    fn engine_labels() -> Vec<Value> {
        let raw = json!([
            {"id": "ws1", "name": "bug", "color": "#ff0000", "taskId": null},
            {"id": "ws2", "name": "ui", "color": "#00ff00"},
            {"id": "c1", "name": "bug", "color": "#ff0000", "taskId": "t1"},
            {"id": "c2", "name": "bug", "color": "#FF0000", "taskId": "t2"},
            {"id": "c3", "name": "bug", "color": "#ff0000", "taskId": "t2"},
            {"id": "c4", "name": "ui", "color": "#0000ff", "taskId": "t1"},
        ]);
        items(&raw).to_vec()
    }

    #[test]
    fn workspace_labels_count_the_tasks_that_carry_them() {
        let found: Vec<(String, Option<usize>)> = workspace_labels(&engine_labels())
            .into_iter()
            .map(|label| (label.id, label.task_count))
            .collect();
        assert_eq!(
            found,
            [("ws1".to_owned(), Some(2)), ("ws2".to_owned(), Some(1))]
        );
    }

    #[test]
    fn stale_copies_are_the_ones_not_yet_renamed_or_recoloured() {
        let all = engine_labels();
        assert_eq!(stale_copies(&all, "bug", None), ["c1", "c2", "c3"]);
        assert_eq!(
            stale_copies(&all, "bug", Some(("bug", "#ff0000"))),
            Vec::<String>::new()
        );
        assert_eq!(
            stale_copies(&all, "bug", Some(("bug", "#3366ff"))),
            ["c1", "c2", "c3"]
        );
        assert_eq!(
            stale_copies(&all, "bug", Some(("defect", "#ff0000"))),
            ["c1", "c2", "c3"]
        );
        assert_eq!(
            stale_copies(&all, "ui", Some(("ui", "#0000ff"))),
            Vec::<String>::new()
        );
        assert_eq!(stale_copies(&all, "gone", None), Vec::<String>::new());
    }
}
