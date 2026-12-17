//! The `tasks.*` operations. Each runs as the caller, with their own engine key: the engine checks
//! their rights and records them as the actor. People in and out are OMZ person ids, text carries OMZ
//! mention markup, and every `{task}` takes a task id or a ref such as `LAU-2`.

use std::ops::RangeInclusive;
use std::result::Result as StdResult;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use omz_core::page::{DEFAULT_LIMIT, MAX_LIMIT, decode_cursor, encode_cursor};
use omz_core::{Actor, AppState, Error, ListQuery, Result, audit, settings};
use omz_mentions::markup;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::bridge::{self, Bridge};
use crate::engine::{ENDPOINT_SETTING, Endpoint};
use crate::hooks;
use crate::kaneo::{Call, Kaneo};
use crate::live::{self, Change};
use crate::model::{
    self, Activity, Comment, Directory, Hit, Label, Link, Priority, Project, Status, Task,
    is_task_ref, items, maybe_text, text, timestamp,
};
use crate::params::{PageQuery, ProjectsQuery, SearchQuery, SortOrder, TaskSort, TasksQuery};
use crate::people::{self, Role, Synced};
use omz_runtime::images::KANEO as IMAGE;
use omz_services::engines::{self, EngineProblem};

pub(crate) const READ: &str = "tasks:read";
pub(crate) const WRITE: &str = "tasks:write";
pub(crate) const ADMIN: &str = "tasks:admin";
/// The engine answers at most this many tasks a page.
const ENGINE_PAGE: u32 = 100;
const SEARCH_LIMIT: u32 = 50;
const DEFAULT_ICON: &str = "Layout";
const KEYS: RangeInclusive<usize> = 2..=10;

#[derive(OpenApi)]
#[openapi(
    paths(
        workspaces, projects_list, project_create, project_get, project_update, project_delete,
        statuses_list, list, create, get_task, update, delete_task, mine, search, comments_list,
        comment_create, comment_update, comment_delete, activity_list, labels_list, label_create,
        label_update, label_delete, label_attach, label_detach, link_add, link_remove,
        admin_status, admin_sync
    ),
    components(schemas(
        Workspace, WorkspacePage, Project, ProjectPage, Status, StatusPage, Task, TaskPage, Comment,
        CommentPage, Activity,
        ActivityPage, Label, LabelPage, Link, Hit, HitPage, Priority, NewProject, ProjectPatch,
        NewTask, TaskPatch, NewComment, NewLabel, LabelPatch, NewLink, EngineStatus, Synced, TaskSort, SortOrder
    )),
    tags((name = "tasks", description = "Projects, tasks, comments and labels"))
)]
pub(crate) struct ApiDoc;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/tasks/workspaces", get(workspaces))
        .route(
            "/api/v1/tasks/workspaces/{workspace}/labels",
            get(labels_list).post(label_create),
        )
        .route(
            "/api/v1/tasks/workspaces/{workspace}/labels/{label}",
            patch(label_update).delete(label_delete),
        )
        .route(
            "/api/v1/tasks/projects",
            get(projects_list).post(project_create),
        )
        .route(
            "/api/v1/tasks/projects/{project}",
            get(project_get)
                .patch(project_update)
                .delete(project_delete),
        )
        .route(
            "/api/v1/tasks/projects/{project}/columns",
            get(statuses_list),
        )
        .route(
            "/api/v1/tasks/projects/{project}/tasks",
            get(list).post(create),
        )
        .route(
            "/api/v1/tasks/items/{task}",
            get(get_task).patch(update).delete(delete_task),
        )
        .route(
            "/api/v1/tasks/items/{task}/comments",
            get(comments_list).post(comment_create),
        )
        .route("/api/v1/tasks/items/{task}/activity", get(activity_list))
        .route(
            "/api/v1/tasks/items/{task}/labels/{label}",
            put(label_attach).delete(label_detach),
        )
        .route("/api/v1/tasks/items/{task}/links", post(link_add))
        .route(
            "/api/v1/tasks/items/{task}/links/{link}",
            delete(link_remove),
        )
        .route(
            "/api/v1/tasks/comments/{comment}",
            patch(comment_update).delete(comment_delete),
        )
        .route("/api/v1/tasks/mine", get(mine))
        .route("/api/v1/tasks/search", get(search))
        .route("/api/v1/tasks/admin/status", get(admin_status))
        .route("/api/v1/tasks/admin/sync", post(admin_sync))
        .route(hooks::PATH, post(hooks::receive))
        .route(live::PATH, get(live::events))
        .with_state(state)
}

fn bad(code: &'static str, message: impl Into<String>) -> Error {
    Error::BadRequest {
        code,
        message: message.into(),
    }
}

/// `tasks:read`, which `tasks:write` and `tasks:admin` include.
pub(crate) fn may_read(actor: &Actor) -> Result<()> {
    if actor.can(WRITE) || actor.can(ADMIN) {
        return Ok(());
    }
    actor.require(READ)
}

/// `tasks:write`, which `tasks:admin` includes.
fn may_write(actor: &Actor) -> Result<()> {
    if actor.can(ADMIN) {
        return Ok(());
    }
    actor.require(WRITE)
}

/// A caller with an engine account, and the engine.
struct Caller {
    bridge: Bridge,
    person: Uuid,
}

fn same_workspace(have: &str, wanted: Option<&str>) -> Result<()> {
    match wanted {
        Some(wanted) if wanted != have => Err(Error::NotFound { what: "workspace" }),
        Some(_) | None => Ok(()),
    }
}

/// What an operation needs of its caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Need {
    Read,
    Write,
}

async fn caller(state: &AppState, actor: &Actor, need: Need) -> Result<Caller> {
    match need {
        Need::Read => may_read(actor)?,
        Need::Write => may_write(actor)?,
    }
    let person = actor.person().ok_or(Error::Unauthorized)?;
    let bridge = bridge::connect(state).await?;
    let user = people::ensure(state, &bridge, person).await?;
    let role = if actor.can(ADMIN) {
        Role::Admin
    } else {
        Role::Member
    };
    people::align_role(state, &bridge, person, &user, role).await?;
    Ok(Caller { bridge, person })
}

impl Caller {
    async fn run(&self, state: &AppState, call: &Call) -> Result<Value> {
        self.bridge.as_person(state, self.person, call).await
    }

    fn workspace(&self) -> &str {
        &self.bridge.workspace
    }

    /// Checks that `wanted` is the workspace every project lives in.
    fn in_workspace(&self, wanted: Option<&str>) -> Result<()> {
        same_workspace(self.workspace(), wanted)
    }

    /// One page of a project's tasks across its columns, and how many pages there are.
    async fn engine_page(&self, state: &AppState, call: &Call) -> Result<(Vec<Value>, u64)> {
        let answer = self.run(state, call).await?;
        let tasks = answer
            .get("data")
            .and_then(|data| data.get("columns"))
            .map_or_default(items)
            .iter()
            .flat_map(|column| column.get("tasks").map_or_default(items))
            .cloned()
            .collect();
        let pages = answer
            .get("pagination")
            .and_then(|pagination| pagination.get("totalPages"))
            .and_then(Value::as_u64)
            .unwrap_or_default();
        Ok((tasks, pages))
    }

    /// Tells open Tasks screens that `kind` happened to the comment `raw` of the engine.
    fn tell_comment(&self, kind: &'static str, raw: &Value) {
        live::publish(Change {
            kind,
            project_id: None,
            task_id: maybe_text(raw, "taskId"),
            reference: None,
            actor_id: self.person,
        });
    }

    /// Tells open Tasks screens that `kind` happened.
    /// Tells live clients the workspace's labels changed.
    fn tell_labels(&self, kind: &'static str) {
        live::publish(Change {
            kind,
            project_id: None,
            task_id: None,
            reference: None,
            actor_id: self.person,
        });
    }

    /// Deletes label `id` the way the engine does it: repeated while it answers `pendingDeletion`.
    async fn drop_label(&self, state: &AppState, id: &str) -> Result<()> {
        for _ in 0..LABEL_DELETE_ROUNDS {
            let answer = self
                .run(state, &Call::delete(&["label", id]).what("label"))
                .await?;
            if !pending_deletion(&answer) {
                return Ok(());
            }
        }
        Err(Error::Conflict {
            code: "tasks_label_deleting",
            message: "the label is still being taken off its tasks; delete it again".to_owned(),
        })
    }

    fn tell(&self, kind: &'static str, project_id: &str, task: Option<&Task>) {
        live::publish(Change {
            kind,
            project_id: Some(project_id.to_owned()),
            task_id: task.map(|task| task.id.clone()),
            reference: task.map(|task| task.reference.clone()),
            actor_id: self.person,
        });
    }

    async fn projects(&self, state: &AppState) -> Result<Vec<Value>> {
        let list = self
            .run(
                state,
                &Call::get(&["project"])
                    .query("workspaceId", self.workspace())
                    .query("includeArchived", "true")
                    .what("project"),
            )
            .await?;
        Ok(items(&list).to_vec())
    }

    /// The project with id or key `wanted`.
    async fn project(&self, state: &AppState, wanted: &str) -> Result<Value> {
        self.projects(state)
            .await?
            .into_iter()
            .find(|project| {
                text(project, "id") == wanted || text(project, "slug").eq_ignore_ascii_case(wanted)
            })
            .ok_or(Error::NotFound { what: "project" })
    }

    /// The engine's task with id or ref `wanted`.
    async fn task(&self, state: &AppState, wanted: &str) -> Result<Value> {
        let call = if is_task_ref(wanted) {
            Call::get(&["task", "by-ticket-id", &wanted.to_ascii_uppercase()])
                .query("workspaceId", self.workspace())
        } else {
            Call::get(&["task", wanted])
        };
        self.run(state, &call.what("task")).await
    }

    /// The workspace's labels as the engine keeps them: the ones people pick from and their per-task copies.
    async fn engine_labels(&self, state: &AppState) -> Result<Vec<Value>> {
        let all = self
            .run(
                state,
                &Call::get(&["label", "workspace", self.workspace()]).what("label"),
            )
            .await?;
        Ok(items(&all).to_vec())
    }

    /// The labels people pick from, without the per-task copies the engine keeps.
    async fn labels(&self, state: &AppState) -> Result<Vec<Label>> {
        Ok(model::workspace_labels(&self.engine_labels(state).await?))
    }

    /// The whole task: its project key, labels and links.
    async fn full(&self, state: &AppState, raw: Value) -> Result<Task> {
        let id = text(&raw, "id");
        let project = self
            .run(
                state,
                &Call::get(&["project", &text(&raw, "projectId")]).what("project"),
            )
            .await?;
        let labels = self
            .run(state, &Call::get(&["label", "task", &id]).what("task"))
            .await?;
        let links = self
            .run(
                state,
                &Call::get(&["external-link", "task", &id]).what("task"),
            )
            .await?;
        let history = self
            .run(state, &Call::get(&["activity", &id]).what("task"))
            .await?;
        let mut raw = raw;
        if let Some(object) = raw.as_object_mut() {
            object.insert("labels".to_owned(), labels);
            object.insert("externalLinks".to_owned(), links);
        }
        let directory = people::directory(state).await?;
        let mut task = model::task(&raw, &text(&project, "slug"), &directory);
        task.creator_id = model::creator(&history, &directory);
        relabel(&mut task.labels, &self.labels(state).await?);
        Ok(task)
    }

    /// `text` for the engine: each mentioned person gets an engine account first.
    async fn engine_text(&self, state: &AppState, omz: &str) -> Result<String> {
        for person in markup::people(omz) {
            if let Err(error) = people::ensure(state, &self.bridge, person).await {
                tracing::debug!(%error, %person, "a mentioned person has no engine account");
            }
        }
        Ok(people::directory(state).await?.to_engine(omz))
    }

    /// The engine user of `person`, made now when needed.
    async fn user(&self, state: &AppState, person: Uuid) -> Result<String> {
        people::ensure(state, &self.bridge, person).await
    }

    /// The engine user for `person`, sent as `assignee_id`; an inactive person fails on that field.
    async fn assignee(&self, state: &AppState, person: Uuid) -> Result<String> {
        self.user(state, person).await.map_err(|error| {
            if people::is_inactive(&error) {
                Error::field(
                    "tasks_person_inactive",
                    "assignee_id",
                    "Choose an active person",
                )
            } else {
                error
            }
        })
    }
}

/// The engine answers a label deletion it has not finished with `pendingDeletion: true`.
fn pending_deletion(answer: &Value) -> bool {
    answer.get("pendingDeletion").and_then(Value::as_bool) == Some(true)
}

/// Gives the engine's per-task label copies the ids of the labels people pick from, by name.
fn relabel(labels: &mut [Label], known: &[Label]) {
    for label in labels {
        if let Some(found) = known.iter().find(|known| known.name == label.name) {
            label.id.clone_from(&found.id);
        }
    }
}

/// A page of `all` at the offset `query.cursor` holds, of `limit` items when the query names none.
fn slice_or<T: Clone>(
    all: &[T],
    query: &ListQuery,
    limit: u32,
) -> Result<(Vec<T>, Option<String>)> {
    let query = ListQuery {
        limit: Some(query.limit.unwrap_or(limit)),
        cursor: query.cursor.clone(),
    };
    slice(all, &query)
}

/// A page of `all` at the offset `query.cursor` holds.
fn slice<T: Clone>(all: &[T], query: &ListQuery) -> Result<(Vec<T>, Option<String>)> {
    let start: usize = query.cursor_key()?.unwrap_or(0);
    let limit = usize::try_from(query.limit()).unwrap_or(usize::MAX);
    let page: Vec<T> = all.iter().skip(start).take(limit).cloned().collect();
    let end = start.saturating_add(page.len());
    let next = if end < all.len() {
        Some(encode_cursor(&end)?)
    } else {
        None
    };
    Ok((page, next))
}

/// A field of a patch: left out, `null`, or a value.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) enum Field<T> {
    #[default]
    Absent,
    Null,
    Value(T),
}

impl<T> Field<T> {
    fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Field<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> StdResult<Self, D::Error> {
        Option::<T>::deserialize(deserializer).map(|value| value.map_or(Self::Null, Self::Value))
    }
}

fn day(field: &'static str, value: &str) -> Result<String> {
    timestamp(value)
        .ok_or_else(|| Error::field("invalid_date", field, "Use a date such as 2027-01-31"))
}

fn title_of(title: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() {
        return Err(Error::field(
            "invalid_title",
            "title",
            "A title is required",
        ));
    }
    Ok(title.to_owned())
}

macro_rules! page_of {
    ($name:ident, $item:ty) => {
        #[derive(Debug, Clone, Serialize, ToSchema)]
        pub(crate) struct $name {
            items: Vec<$item>,
            next_cursor: Option<String>,
        }

        impl $name {
            fn of((items, next_cursor): (Vec<$item>, Option<String>)) -> Self {
                Self { items, next_cursor }
            }
        }
    };
}

page_of!(WorkspacePage, Workspace);
page_of!(ProjectPage, Project);
page_of!(StatusPage, Status);
page_of!(TaskPage, Task);
page_of!(CommentPage, Comment);
page_of!(ActivityPage, Activity);
page_of!(LabelPage, Label);
page_of!(HitPage, Hit);

/// The space every project lives in. There is one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Workspace {
    id: String,
    name: String,
}

#[utoipa::path(get, path = "/api/v1/tasks/workspaces", operation_id = "tasks.workspaces", tag = "tasks",
    summary = "List the workspaces projects live in; there is one",
    responses((status = 200, body = WorkspacePage)))]
async fn workspaces(State(state): State<AppState>, actor: Actor) -> Result<Json<WorkspacePage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let workspace = Workspace {
        id: caller.workspace().to_owned(),
        name: bridge::WORKSPACE_NAME.to_owned(),
    };
    Ok(Json(WorkspacePage::of((vec![workspace], None))))
}

#[utoipa::path(get, path = "/api/v1/tasks/projects", operation_id = "tasks.projects", tag = "tasks",
    summary = "List projects, archived ones included",
    params(ProjectsQuery),
    responses((status = 200, body = ProjectPage)))]
async fn projects_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<ProjectsQuery>,
) -> Result<Json<ProjectPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    caller.in_workspace(query.workspace.as_deref())?;
    let all: Vec<Project> = caller
        .projects(&state)
        .await?
        .iter()
        .map(model::project)
        .filter(|project| {
            query
                .archived
                .is_none_or(|archived| project.archived == archived)
        })
        .collect();
    let list = ListQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    Ok(Json(ProjectPage::of(slice(&all, &list)?)))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewProject {
    /// From `tasks.workspaces`; the one workspace when left out.
    workspace_id: Option<String>,
    name: String,
    /// 2 to 10 letters and digits, starting with a letter, that prefix task refs. Unique.
    key: String,
    /// An icon name, `Layout` when left out.
    icon: Option<String>,
    description: Option<String>,
}

fn key_of(key: &str) -> Result<String> {
    let key = key.trim().to_ascii_uppercase();
    let valid = KEYS.contains(&key.len())
        && key.starts_with(|c: char| c.is_ascii_alphabetic())
        && key.chars().all(|c| c.is_ascii_alphanumeric());
    if !valid {
        return Err(Error::field(
            "invalid_key",
            "key",
            "Use 2 to 10 letters and digits, starting with a letter",
        ));
    }
    Ok(key)
}

/// A 409 from the engine on a project write is a key another project has.
fn key_taken(key: &str) -> impl Fn(Error) -> Error {
    move |error| {
        if matches!(error, Error::Conflict { .. }) {
            Error::Conflict {
                code: "project_key_taken",
                message: format!("another project has the key {key}"),
            }
        } else {
            error
        }
    }
}

fn name_of(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::field("invalid_name", "name", "A name is required"));
    }
    Ok(name.to_owned())
}

#[utoipa::path(post, path = "/api/v1/tasks/projects", operation_id = "tasks.project_create", tag = "tasks",
    summary = "Create a project",
    description = "Its statuses start as To Do, In Progress, In Review and Done. `409 project_key_taken` when another project has the key.",
    request_body = NewProject,
    responses((status = 201, body = Project)))]
async fn project_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<NewProject>,
) -> Result<(StatusCode, Json<Project>)> {
    let name = name_of(&input.name)?;
    let key = key_of(&input.key)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    caller.in_workspace(input.workspace_id.as_deref())?;
    let icon = input.icon.unwrap_or_else(|| DEFAULT_ICON.to_owned());
    let made = caller
        .run(
            &state,
            &Call::post(
                &["project"],
                json!({"name": name, "workspaceId": caller.workspace(), "icon": icon, "slug": key}),
            )
            .what("project"),
        )
        .await
        .map_err(key_taken(&key))?;
    let id = text(&made, "id");
    let made = match input.description {
        Some(description) => {
            caller
                .run(
                    &state,
                    &Call::put(
                        &["project", &id],
                        json!({"name": name, "icon": icon, "slug": key, "description": description, "isPublic": false}),
                    )
                    .what("project"),
                )
                .await?
        }
        None => made,
    };
    hooks::register(&state, &caller.bridge, &id, &hooks::url(&state).await?).await?;
    caller.tell("project.created", &id, None);
    Ok((StatusCode::CREATED, Json(model::project(&made))))
}

#[utoipa::path(get, path = "/api/v1/tasks/projects/{project}", operation_id = "tasks.project", tag = "tasks",
    summary = "Get a project by id or key",
    params(("project" = String, Path, description = "Project id or key, such as LAU")),
    responses((status = 200, body = Project)))]
async fn project_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
) -> Result<Json<Project>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    Ok(Json(model::project(
        &caller.project(&state, &project).await?,
    )))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProjectPatch {
    name: Option<String>,
    /// A new key renames the refs of every task in the project.
    key: Option<String>,
    icon: Option<String>,
    description: Option<String>,
    /// Archive or restore the project.
    archived: Option<bool>,
}

#[utoipa::path(patch, path = "/api/v1/tasks/projects/{project}", operation_id = "tasks.project_update", tag = "tasks",
    summary = "Rename, re-key, describe, archive or restore a project",
    params(("project" = String, Path, description = "Project id or key")),
    request_body = ProjectPatch,
    responses((status = 200, body = Project)))]
async fn project_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
    Json(input): Json<ProjectPatch>,
) -> Result<Json<Project>> {
    let name = input.name.as_deref().map(name_of).transpose()?;
    let key = input.key.as_deref().map(key_of).transpose()?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let current = caller.project(&state, &project).await?;
    let id = text(&current, "id");
    let edited =
        name.is_some() || key.is_some() || input.icon.is_some() || input.description.is_some();
    if edited {
        let body = json!({
            "name": name.unwrap_or_else(|| text(&current, "name")),
            "icon": input.icon.unwrap_or_else(|| text(&current, "icon")),
            "slug": key.unwrap_or_else(|| text(&current, "slug")),
            "description": input.description.unwrap_or_else(|| text(&current, "description")),
            "isPublic": current.get("isPublic").and_then(Value::as_bool).unwrap_or(false),
        });
        let key = text(&body, "slug");
        caller
            .run(&state, &Call::put(&["project", &id], body).what("project"))
            .await
            .map_err(key_taken(&key))?;
    }
    if let Some(archived) = input.archived {
        let verb = if archived { "archive" } else { "unarchive" };
        caller
            .run(
                &state,
                &Call::put(&["project", &id, verb], json!({})).what("project"),
            )
            .await?;
    }
    caller.tell("project.updated", &id, None);
    Ok(Json(model::project(&caller.project(&state, &id).await?)))
}

#[utoipa::path(delete, path = "/api/v1/tasks/projects/{project}", operation_id = "tasks.project_delete", tag = "tasks",
    summary = "Delete a project and all its tasks (admin)",
    params(("project" = String, Path, description = "Project id or key")),
    responses((status = 204)))]
async fn project_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
) -> Result<StatusCode> {
    actor.require(ADMIN)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let id = text(&caller.project(&state, &project).await?, "id");
    caller
        .run(&state, &Call::delete(&["project", &id]).what("project"))
        .await?;
    sqlx::query("DELETE FROM omz.tasks_hooks WHERE project_id = $1")
        .bind(&id)
        .execute(state.db()?.pool())
        .await?;
    caller.tell("project.deleted", &id, None);
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/tasks/projects/{project}/columns", operation_id = "tasks.columns", tag = "tasks",
    summary = "List the statuses of a project, its board columns, in order; all on one page",
    params(("project" = String, Path, description = "Project id or key")),
    responses((status = 200, body = StatusPage)))]
async fn statuses_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
) -> Result<Json<StatusPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let id = text(&caller.project(&state, &project).await?, "id");
    Ok(Json(StatusPage::of((
        statuses(&state, &caller, &id).await?,
        None,
    ))))
}

async fn statuses(state: &AppState, caller: &Caller, project: &str) -> Result<Vec<Status>> {
    let columns = caller
        .run(state, &Call::get(&["column", project]).what("project"))
        .await?;
    let mut statuses: Vec<Status> = items(&columns).iter().map(model::status).collect();
    statuses.sort_by_key(|status| status.position);
    Ok(statuses)
}

#[utoipa::path(get, path = "/api/v1/tasks/projects/{project}/tasks", operation_id = "tasks.list", tag = "tasks",
    summary = "List a project's tasks, grouped by status in board order",
    description = "Archived tasks are left out. Within a status, tasks follow `sort` and `order`.",
    params(("project" = String, Path, description = "Project id or key"), TasksQuery),
    responses((status = 200, body = TaskPage)))]
async fn list(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
    Query(query): Query<TasksQuery>,
) -> Result<Json<TaskPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let found = caller.project(&state, &project).await?;
    let page: u32 = query
        .cursor
        .as_deref()
        .map(decode_cursor)
        .transpose()?
        .unwrap_or(1);
    let directory = people::directory(&state).await?;
    let Some(call) = tasks_call(&text(&found, "id"), &query, page, &directory)? else {
        return Ok(Json(TaskPage::of((Vec::new(), None))));
    };
    let (raws, pages) = caller.engine_page(&state, &call).await?;
    let labels = caller.labels(&state).await?;
    let key = text(&found, "slug");
    let tasks = raws
        .iter()
        .map(|raw| labelled(raw, &key, &directory, &labels))
        .collect();
    let next = if u64::from(page) < pages {
        Some(encode_cursor(&page.saturating_add(1))?)
    } else {
        None
    };
    Ok(Json(TaskPage::of((tasks, next))))
}

/// A task of a list, its labels with the ids people pick from.
fn labelled(raw: &Value, key: &str, directory: &Directory, labels: &[Label]) -> Task {
    let mut task = model::task(raw, key, directory);
    relabel(&mut task.labels, labels);
    task
}

/// The engine query for page `page` of a project's tasks; none when the asked-for assignee has no
/// engine account, and so no tasks.
fn tasks_call(
    project: &str,
    query: &TasksQuery,
    page: u32,
    directory: &Directory,
) -> Result<Option<Call>> {
    let limit = query
        .limit
        .map_or(DEFAULT_LIMIT, |limit| limit.clamp(1, ENGINE_PAGE));
    let mut call = Call::get(&["task", "tasks", project])
        .query("page", page.to_string())
        .query("limit", limit.to_string())
        .what("project");
    if let Some(status) = &query.status {
        call = call.query("status", status.as_str());
    }
    if let Some(priority) = query.priority {
        call = call.query("priority", priority.as_str());
    }
    if let Some(person) = query.assignee_id {
        let Some(user) = directory.user(person) else {
            return Ok(None);
        };
        call = call.query("assigneeId", user);
    }
    if let Some(before) = &query.due_before {
        call = call.query("dueBefore", day("due_before", before)?);
    }
    if let Some(after) = &query.due_after {
        call = call.query("dueAfter", day("due_after", after)?);
    }
    if let Some(sort) = query.sort {
        call = call.query("sortBy", sort.engine());
    }
    if let Some(order) = query.order {
        call = call.query("sortOrder", order.engine());
    }
    Ok(Some(call))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewTask {
    title: String,
    /// Text with mentions written `@[Name](person:<uuid>)`.
    description: Option<String>,
    /// A status id of the project; its first status when left out.
    status: Option<String>,
    priority: Option<Priority>,
    assignee_id: Option<Uuid>,
    /// `YYYY-MM-DD`.
    due_date: Option<String>,
    /// `YYYY-MM-DD`.
    start_date: Option<String>,
    /// Label ids from `tasks.labels`.
    label_ids: Option<Vec<String>>,
}

fn set(body: &mut Map<String, Value>, key: &str, value: impl Into<Value>) {
    body.insert(key.to_owned(), value.into());
}

#[utoipa::path(post, path = "/api/v1/tasks/projects/{project}/tasks", operation_id = "tasks.create", tag = "tasks",
    summary = "Create a task",
    description = "People mentioned in the description and the assignee are notified.",
    params(("project" = String, Path, description = "Project id or key")),
    request_body = NewTask,
    responses((status = 201, body = Task)))]
async fn create(
    State(state): State<AppState>,
    actor: Actor,
    Path(project): Path<String>,
    Json(input): Json<NewTask>,
) -> Result<(StatusCode, Json<Task>)> {
    let title = title_of(&input.title)?;
    let due = input
        .due_date
        .as_deref()
        .map(|at| day("due_date", at))
        .transpose()?;
    let start = input
        .start_date
        .as_deref()
        .map(|at| day("start_date", at))
        .transpose()?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let id = text(&caller.project(&state, &project).await?, "id");
    let status = match input.status {
        Some(status) => status,
        None => statuses(&state, &caller, &id)
            .await?
            .first()
            .map_or_else(|| "to-do".to_owned(), |status| status.id.clone()),
    };
    let description = caller
        .engine_text(&state, input.description.as_deref().unwrap_or_default())
        .await?;
    let mut body = Map::new();
    set(&mut body, "title", title);
    set(&mut body, "description", description);
    set(
        &mut body,
        "priority",
        input.priority.unwrap_or_default().as_str(),
    );
    set(&mut body, "status", status);
    if let Some(person) = input.assignee_id {
        set(&mut body, "userId", caller.assignee(&state, person).await?);
    }
    if let Some(due) = due {
        set(&mut body, "dueDate", due);
    }
    if let Some(start) = start {
        set(&mut body, "startDate", start);
    }
    let made = caller
        .run(
            &state,
            &Call::post(&["task", &id], Value::Object(body)).what("project"),
        )
        .await?;
    if let Some(wanted) = &input.label_ids {
        set_labels(&state, &caller, &text(&made, "id"), wanted).await?;
    }
    let task = caller.full(&state, made).await?;
    caller.tell("task.created", &task.project_id, Some(&task));
    Ok((StatusCode::CREATED, Json(task)))
}

#[utoipa::path(get, path = "/api/v1/tasks/items/{task}", operation_id = "tasks.get", tag = "tasks",
    summary = "Get a task by id or ref",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2")),
    responses((status = 200, body = Task)))]
async fn get_task(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
) -> Result<Json<Task>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let raw = caller.task(&state, &task).await?;
    Ok(Json(caller.full(&state, raw).await?))
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct TaskPatch {
    title: Option<String>,
    /// Text with mentions written `@[Name](person:<uuid>)`.
    description: Option<String>,
    /// A status id of the project.
    status: Option<String>,
    priority: Option<Priority>,
    /// `null` unassigns the task.
    #[serde(default)]
    #[schema(value_type = Option<Uuid>)]
    assignee_id: Field<Uuid>,
    /// `YYYY-MM-DD`; `null` clears it.
    #[serde(default)]
    #[schema(value_type = Option<String>)]
    due_date: Field<String>,
    /// `YYYY-MM-DD`; `null` clears it.
    #[serde(default)]
    #[schema(value_type = Option<String>)]
    start_date: Field<String>,
    /// Label ids from `tasks.labels`: the task's whole set of labels.
    label_ids: Option<Vec<String>>,
}

/// The engine calls a patch makes, one per field, in a fixed order.
fn changes(
    id: &str,
    patch: &TaskPatch,
    description: Option<String>,
    assignee: Option<String>,
) -> Result<Vec<Call>> {
    let mut calls = Vec::new();
    let field = |name: &str, body: Value| Call::put(&["task", name, id], body).what("task");
    if let Some(title) = &patch.title {
        calls.push(field("title", json!({"title": title_of(title)?})));
    }
    if let Some(description) = description {
        calls.push(field("description", json!({"description": description})));
    }
    if let Some(status) = &patch.status {
        calls.push(field("status", json!({"status": status})));
    }
    if let Some(priority) = patch.priority {
        calls.push(field("priority", json!({"priority": priority.as_str()})));
    }
    if !patch.assignee_id.is_absent() {
        calls.push(field(
            "assignee",
            json!({"userId": assignee.unwrap_or_default()}),
        ));
    }
    match &patch.due_date {
        Field::Absent => {}
        Field::Null => calls.push(field("due-date", json!({"dueDate": ""}))),
        Field::Value(at) => calls.push(field("due-date", json!({"dueDate": day("due_date", at)?}))),
    }
    match &patch.start_date {
        Field::Absent => {}
        Field::Null => {
            calls.push(Call::patch(&["task", id], json!({"startDate": null})).what("task"));
        }
        Field::Value(at) => calls.push(
            Call::patch(&["task", id], json!({"startDate": day("start_date", at)?})).what("task"),
        ),
    }
    Ok(calls)
}

#[utoipa::path(patch, path = "/api/v1/tasks/items/{task}", operation_id = "tasks.update", tag = "tasks",
    summary = "Change a task's title, description, status, priority, assignee, dates or labels",
    description = "Fields left out stay as they are; `null` clears `assignee_id`, `due_date` and `start_date`, and `label_ids` replaces the set. A new assignee and newly mentioned people are notified.",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2")),
    request_body = TaskPatch,
    responses((status = 200, body = Task)))]
async fn update(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
    Json(input): Json<TaskPatch>,
) -> Result<Json<Task>> {
    changes("check", &input, None, None)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let before = caller.task(&state, &task).await?;
    let id = text(&before, "id");
    apply(&state, &caller, &id, &input).await?;
    let raw = caller
        .run(&state, &Call::get(&["task", &id]).what("task"))
        .await?;
    let task = caller.full(&state, raw).await?;
    if input.description.is_some() {
        let directory = people::directory(&state).await?;
        let old = directory.to_omz(&text(&before, "description"));
        hooks::mentioned_anew(&state, caller.person, &task, &old).await;
    }
    caller.tell("task.updated", &task.project_id, Some(&task));
    Ok(Json(task))
}

/// Makes the engine calls `input` asks for on task `id`.
async fn apply(state: &AppState, caller: &Caller, id: &str, input: &TaskPatch) -> Result<()> {
    let description = match &input.description {
        Some(text) => Some(caller.engine_text(state, text).await?),
        None => None,
    };
    let assignee = match input.assignee_id {
        Field::Value(person) => Some(caller.assignee(state, person).await?),
        Field::Null | Field::Absent => None,
    };
    for call in changes(id, input, description, assignee)? {
        caller.run(state, &call).await?;
    }
    if let Some(wanted) = &input.label_ids {
        set_labels(state, caller, id, wanted).await?;
    }
    Ok(())
}

/// Gives task `id` exactly the labels `wanted`, by the ids people pick from.
async fn set_labels(state: &AppState, caller: &Caller, id: &str, wanted: &[String]) -> Result<()> {
    let known = caller.labels(state).await?;
    let wanted: Vec<&Label> = wanted
        .iter()
        .map(|wanted| {
            known
                .iter()
                .find(|label| label.id == *wanted)
                .ok_or_else(|| {
                    Error::field("unknown_label", "label_ids", "This label does not exist")
                })
        })
        .collect::<Result<_>>()?;
    let on_task = caller
        .run(state, &Call::get(&["label", "task", id]).what("task"))
        .await?;
    let copies = items(&on_task);
    for copy in copies {
        if !wanted.iter().any(|label| label.name == text(copy, "name")) {
            caller
                .run(
                    state,
                    &Call::delete(&["label", &text(copy, "id"), "task"]).what("label"),
                )
                .await?;
        }
    }
    for label in wanted {
        if !copies.iter().any(|copy| text(copy, "name") == label.name) {
            caller
                .run(
                    state,
                    &Call::put(&["label", &label.id, "task"], json!({"taskId": id})).what("label"),
                )
                .await?;
        }
    }
    Ok(())
}

#[utoipa::path(delete, path = "/api/v1/tasks/items/{task}", operation_id = "tasks.delete", tag = "tasks",
    summary = "Delete a task with its comments",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2")),
    responses((status = 204)))]
async fn delete_task(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
) -> Result<StatusCode> {
    let caller = caller(&state, &actor, Need::Write).await?;
    let raw = caller.task(&state, &task).await?;
    let id = text(&raw, "id");
    caller
        .run(&state, &Call::delete(&["task", &id]).what("task"))
        .await?;
    live::publish(Change {
        kind: "task.deleted",
        project_id: maybe_text(&raw, "projectId"),
        task_id: Some(id),
        reference: None,
        actor_id: caller.person,
    });
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/tasks/mine", operation_id = "tasks.mine", tag = "tasks",
    summary = "List the tasks assigned to you in every project, done ones included",
    description = "Projects that are archived are left out.",
    params(PageQuery),
    responses((status = 200, body = TaskPage)))]
async fn mine(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<PageQuery>,
) -> Result<Json<TaskPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let directory = people::directory(&state).await?;
    let user = caller.user(&state, caller.person).await?;
    let labels = caller.labels(&state).await?;
    let mut all = Vec::new();
    let projects = caller.projects(&state).await?;
    let open = projects
        .iter()
        .filter(|project| project.get("archivedAt").is_none_or(Value::is_null));
    for project in open {
        let key = text(project, "slug");
        let mut page: u32 = 1;
        loop {
            let call = Call::get(&["task", "tasks", &text(project, "id")])
                .query("assigneeId", user.as_str())
                .query("page", page.to_string())
                .query("limit", ENGINE_PAGE.to_string())
                .what("project");
            let (raws, pages) = caller.engine_page(&state, &call).await?;
            all.extend(
                raws.iter()
                    .map(|raw| labelled(raw, &key, &directory, &labels)),
            );
            if u64::from(page) >= pages {
                break;
            }
            page = page.saturating_add(1);
        }
    }
    Ok(Json(TaskPage::of(slice(&all, &query.list())?)))
}

#[utoipa::path(get, path = "/api/v1/tasks/search", operation_id = "tasks.search", tag = "tasks",
    summary = "Find tasks by words in their title or description",
    params(SearchQuery),
    responses((status = 200, body = HitPage)))]
async fn search(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<SearchQuery>,
) -> Result<Json<HitPage>> {
    let q = query.q.trim();
    if q.is_empty() {
        return Err(bad("invalid_query", "q is required"));
    }
    let limit = query.limit.unwrap_or(20);
    let hits = find(&state, &actor, q, limit, query.project.as_deref()).await?;
    Ok(Json(HitPage::of((hits, None))))
}

/// The tasks the engine finds for `q` as `actor`, best first: at most `limit`, and never more than 50.
/// `project` is an id or key. `mentions.search` finds tasks through this too.
pub(crate) async fn find(
    state: &AppState,
    actor: &Actor,
    q: &str,
    limit: u32,
    project: Option<&str>,
) -> Result<Vec<Hit>> {
    let caller = caller(state, actor, Need::Read).await?;
    let mut call = Call::get(&["search"])
        .query("q", q)
        .query("workspaceId", caller.workspace())
        .query("type", "tasks")
        .query("limit", limit.clamp(1, SEARCH_LIMIT).to_string());
    if let Some(project) = project {
        call = call.query(
            "projectId",
            text(&caller.project(state, project).await?, "id"),
        );
    }
    let found = caller.run(state, &call).await?;
    Ok(found
        .get("results")
        .map_or_default(items)
        .iter()
        .map(model::hit)
        .collect())
}

#[utoipa::path(get, path = "/api/v1/tasks/items/{task}/comments", operation_id = "tasks.comments", tag = "tasks",
    summary = "List a task's comments, oldest first",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2"), PageQuery),
    responses((status = 200, body = CommentPage)))]
async fn comments_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
    Query(query): Query<PageQuery>,
) -> Result<Json<CommentPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let id = text(&caller.task(&state, &task).await?, "id");
    let found = caller
        .run(&state, &Call::get(&["comment", &id]).what("task"))
        .await?;
    let directory = people::directory(&state).await?;
    let mut all: Vec<Comment> = items(&found)
        .iter()
        .map(|raw| model::comment(raw, &directory))
        .collect();
    all.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Ok(Json(CommentPage::of(slice(&all, &query.list())?)))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewComment {
    /// Text with mentions written `@[Name](person:<uuid>)`; mentioned people are notified.
    body: String,
}

fn body_of(body: &str) -> Result<&str> {
    if body.trim().is_empty() {
        return Err(Error::field("invalid_body", "body", "Write a comment"));
    }
    Ok(body)
}

#[utoipa::path(post, path = "/api/v1/tasks/items/{task}/comments", operation_id = "tasks.comment", tag = "tasks",
    summary = "Comment on a task",
    description = "The assignee and the people mentioned are notified.",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2")),
    request_body = NewComment,
    responses((status = 201, body = Comment)))]
async fn comment_create(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
    Json(input): Json<NewComment>,
) -> Result<(StatusCode, Json<Comment>)> {
    let body = body_of(&input.body)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let id = text(&caller.task(&state, &task).await?, "id");
    let content = caller.engine_text(&state, body).await?;
    let made = caller
        .run(
            &state,
            &Call::post(&["comment", &id], json!({"content": content})).what("task"),
        )
        .await?;
    let directory = people::directory(&state).await?;
    let comment = model::comment(&made, &directory);
    caller.tell_comment("comment.created", &made);
    Ok((StatusCode::CREATED, Json(comment)))
}

#[utoipa::path(patch, path = "/api/v1/tasks/comments/{comment}", operation_id = "tasks.comment_update", tag = "tasks",
    summary = "Edit your comment",
    description = "Only its author may; anyone else gets 404.",
    params(("comment" = String, Path, description = "Comment id")),
    request_body = NewComment,
    responses((status = 200, body = Comment)))]
async fn comment_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(comment): Path<String>,
    Json(input): Json<NewComment>,
) -> Result<Json<Comment>> {
    let body = body_of(&input.body)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let content = caller.engine_text(&state, body).await?;
    let edited = caller
        .run(
            &state,
            &Call::put(&["comment", &comment], json!({"content": content})).what("comment"),
        )
        .await?;
    let directory = people::directory(&state).await?;
    caller.tell_comment("comment.updated", &edited);
    Ok(Json(model::comment(&edited, &directory)))
}

#[utoipa::path(delete, path = "/api/v1/tasks/comments/{comment}", operation_id = "tasks.comment_delete", tag = "tasks",
    summary = "Delete your comment",
    description = "Only its author may; anyone else gets 404.",
    params(("comment" = String, Path, description = "Comment id")),
    responses((status = 204)))]
async fn comment_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(comment): Path<String>,
) -> Result<StatusCode> {
    let caller = caller(&state, &actor, Need::Write).await?;
    let gone = caller
        .run(
            &state,
            &Call::delete(&["comment", &comment]).what("comment"),
        )
        .await?;
    caller.tell_comment("comment.deleted", &gone);
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/tasks/items/{task}/activity", operation_id = "tasks.activity", tag = "tasks",
    summary = "List what happened to a task, newest first",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2"), PageQuery),
    responses((status = 200, body = ActivityPage)))]
async fn activity_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
    Query(query): Query<PageQuery>,
) -> Result<Json<ActivityPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    let id = text(&caller.task(&state, &task).await?, "id");
    let found = caller
        .run(&state, &Call::get(&["activity", &id]).what("task"))
        .await?;
    let directory = people::directory(&state).await?;
    let mut all: Vec<Activity> = items(&found)
        .iter()
        .map(|raw| model::activity(raw, &directory))
        .collect();
    all.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(Json(ActivityPage::of(slice(&all, &query.list())?)))
}

#[utoipa::path(get, path = "/api/v1/tasks/workspaces/{workspace}/labels", operation_id = "tasks.labels", tag = "tasks",
    summary = "List the labels people put on tasks, by name",
    description = "Without `limit`, a page holds up to 200.",
    params(("workspace" = String, Path, description = "Workspace id from tasks.workspaces"), PageQuery),
    responses((status = 200, body = LabelPage)))]
async fn labels_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(workspace): Path<String>,
    Query(query): Query<PageQuery>,
) -> Result<Json<LabelPage>> {
    let caller = caller(&state, &actor, Need::Read).await?;
    caller.in_workspace(Some(workspace.as_str()))?;
    let mut all = caller.labels(&state).await?;
    all.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Json(LabelPage::of(slice_or(
        &all,
        &query.list(),
        MAX_LIMIT,
    )?)))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewLabel {
    name: String,
    /// A `#rrggbb` colour.
    color: String,
}

fn color_of(color: &str) -> Result<String> {
    let hex = color.strip_prefix('#').unwrap_or_default();
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::field(
            "invalid_color",
            "color",
            "Use #rrggbb, such as #3366ff",
        ));
    }
    Ok(color.to_ascii_lowercase())
}

#[utoipa::path(post, path = "/api/v1/tasks/workspaces/{workspace}/labels", operation_id = "tasks.label_create", tag = "tasks",
    summary = "Create a label",
    description = "`409 label_exists` when there is one with the name.",
    params(("workspace" = String, Path, description = "Workspace id from tasks.workspaces")),
    request_body = NewLabel,
    responses((status = 201, body = Label)))]
async fn label_create(
    State(state): State<AppState>,
    actor: Actor,
    Path(workspace): Path<String>,
    Json(input): Json<NewLabel>,
) -> Result<(StatusCode, Json<Label>)> {
    let name = name_of(&input.name)?;
    let color = color_of(&input.color)?;
    let caller = caller(&state, &actor, Need::Write).await?;
    caller.in_workspace(Some(workspace.as_str()))?;
    if caller
        .labels(&state)
        .await?
        .iter()
        .any(|label| label.name == name)
    {
        return Err(label_exists(&name));
    }
    let made = caller
        .run(
            &state,
            &Call::post(
                &["label"],
                json!({"name": name, "color": color, "workspaceId": caller.workspace()}),
            )
            .what("label"),
        )
        .await?;
    caller.tell_labels("label.created");
    Ok((StatusCode::CREATED, Json(model::label(&made))))
}

fn label_exists(name: &str) -> Error {
    Error::Conflict {
        code: "label_exists",
        message: format!("there is already a label {name}"),
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct LabelPatch {
    name: Option<String>,
    /// A `#rrggbb` colour.
    color: Option<String>,
}

#[utoipa::path(patch, path = "/api/v1/tasks/workspaces/{workspace}/labels/{label}", operation_id = "tasks.label_update", tag = "tasks",
    summary = "Rename or recolour a label",
    description = "The tasks that carry it change with it. Fields left out stay as they are. `409 label_exists` when another label has the name.",
    params(
        ("workspace" = String, Path, description = "Workspace id from tasks.workspaces"),
        ("label" = String, Path, description = "Label id from tasks.labels"),
    ),
    request_body = LabelPatch,
    responses((status = 200, body = Label)))]
async fn label_update(
    State(state): State<AppState>,
    actor: Actor,
    Path((workspace, label)): Path<(String, String)>,
    Json(input): Json<LabelPatch>,
) -> Result<Json<Label>> {
    let name = input.name.as_deref().map(name_of).transpose()?;
    let color = input.color.as_deref().map(color_of).transpose()?;
    let caller = caller(&state, &actor, Need::Write).await?;
    caller.in_workspace(Some(workspace.as_str()))?;
    let known = caller.labels(&state).await?;
    let old = known
        .iter()
        .find(|known| known.id == label)
        .ok_or(Error::NotFound { what: "label" })?;
    let new = Label {
        name: name.unwrap_or_else(|| old.name.clone()),
        color: color.unwrap_or_else(|| old.color.clone()),
        ..old.clone()
    };
    if known
        .iter()
        .any(|other| other.id != new.id && other.name == new.name)
    {
        return Err(label_exists(&new.name));
    }
    let body = json!({"name": new.name, "color": new.color});
    caller
        .run(
            &state,
            &Call::put(&["label", &new.id], body.clone()).what("label"),
        )
        .await?;
    let all = caller.engine_labels(&state).await?;
    for copy in model::stale_copies(&all, &old.name, Some((&new.name, &new.color))) {
        caller
            .run(
                &state,
                &Call::put(&["label", &copy], body.clone()).what("label"),
            )
            .await?;
    }
    let data = json!({"name": new.name, "color": new.color, "was": old.name});
    audit::record(
        state.db()?.pool(),
        &actor,
        "tasks.label.update",
        &format!("tasks/labels/{}", new.id),
        &data,
    )
    .await?;
    caller.tell_labels("label.updated");
    Ok(Json(new))
}

/// The engine takes a big label off its tasks a batch at a time; past this many rounds the caller asks again.
const LABEL_DELETE_ROUNDS: usize = 200;

#[utoipa::path(delete, path = "/api/v1/tasks/workspaces/{workspace}/labels/{label}", operation_id = "tasks.label_delete", tag = "tasks",
    summary = "Delete a label and take it off every task",
    description = "`409 tasks_label_deleting` when the label is on so many tasks that the engine is still taking it off them: delete it again.",
    params(
        ("workspace" = String, Path, description = "Workspace id from tasks.workspaces"),
        ("label" = String, Path, description = "Label id from tasks.labels"),
    ),
    responses((status = 204)))]
async fn label_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path((workspace, label)): Path<(String, String)>,
) -> Result<StatusCode> {
    let caller = caller(&state, &actor, Need::Write).await?;
    caller.in_workspace(Some(workspace.as_str()))?;
    let label = known_label(&state, &caller, &label).await?;
    caller.drop_label(&state, &label.id).await?;
    let all = caller.engine_labels(&state).await?;
    for copy in model::stale_copies(&all, &label.name, None) {
        caller
            .run(&state, &Call::delete(&["label", &copy]).what("label"))
            .await?;
    }
    let data = json!({"name": label.name, "tasks": label.task_count});
    audit::record(
        state.db()?.pool(),
        &actor,
        "tasks.label.delete",
        &format!("tasks/labels/{}", label.id),
        &data,
    )
    .await?;
    caller.tell_labels("label.deleted");
    Ok(StatusCode::NO_CONTENT)
}

/// The label people pick from with id `wanted`.
async fn known_label(state: &AppState, caller: &Caller, wanted: &str) -> Result<Label> {
    caller
        .labels(state)
        .await?
        .into_iter()
        .find(|label| label.id == wanted)
        .ok_or(Error::NotFound { what: "label" })
}

#[utoipa::path(put, path = "/api/v1/tasks/items/{task}/labels/{label}", operation_id = "tasks.label_attach", tag = "tasks",
    summary = "Put a label on a task",
    params(
        ("task" = String, Path, description = "Task id or ref, such as LAU-2"),
        ("label" = String, Path, description = "Label id from tasks.labels"),
    ),
    responses((status = 200, body = Task)))]
async fn label_attach(
    State(state): State<AppState>,
    actor: Actor,
    Path((task, label)): Path<(String, String)>,
) -> Result<Json<Task>> {
    let caller = caller(&state, &actor, Need::Write).await?;
    let raw = caller.task(&state, &task).await?;
    let label = known_label(&state, &caller, &label).await?;
    caller
        .run(
            &state,
            &Call::put(
                &["label", &label.id, "task"],
                json!({"taskId": text(&raw, "id")}),
            )
            .what("label"),
        )
        .await?;
    let task = caller.full(&state, raw).await?;
    caller.tell("task.updated", &task.project_id, Some(&task));
    Ok(Json(task))
}

#[utoipa::path(delete, path = "/api/v1/tasks/items/{task}/labels/{label}", operation_id = "tasks.label_detach", tag = "tasks",
    summary = "Take a label off a task",
    params(
        ("task" = String, Path, description = "Task id or ref, such as LAU-2"),
        ("label" = String, Path, description = "Label id from tasks.labels"),
    ),
    responses((status = 200, body = Task)))]
async fn label_detach(
    State(state): State<AppState>,
    actor: Actor,
    Path((task, label)): Path<(String, String)>,
) -> Result<Json<Task>> {
    let caller = caller(&state, &actor, Need::Write).await?;
    let raw = caller.task(&state, &task).await?;
    let label = known_label(&state, &caller, &label).await?;
    let on_task = caller
        .run(
            &state,
            &Call::get(&["label", "task", &text(&raw, "id")]).what("task"),
        )
        .await?;
    for copy in items(&on_task)
        .iter()
        .filter(|copy| text(copy, "name") == label.name)
    {
        caller
            .run(
                &state,
                &Call::delete(&["label", &text(copy, "id"), "task"]).what("label"),
            )
            .await?;
    }
    let task = caller.full(&state, raw).await?;
    caller.tell("task.updated", &task.project_id, Some(&task));
    Ok(Json(task))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewLink {
    /// An `http` or `https` URL.
    url: String,
    title: Option<String>,
}

#[utoipa::path(post, path = "/api/v1/tasks/items/{task}/links", operation_id = "tasks.link_add", tag = "tasks",
    summary = "Link a task to a web page",
    params(("task" = String, Path, description = "Task id or ref, such as LAU-2")),
    request_body = NewLink,
    responses((status = 201, body = Link)))]
async fn link_add(
    State(state): State<AppState>,
    actor: Actor,
    Path(task): Path<String>,
    Json(input): Json<NewLink>,
) -> Result<(StatusCode, Json<Link>)> {
    let parsed = url::Url::parse(input.url.trim())
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or_else(|| Error::field("invalid_url", "url", "Use an http or https URL"))?;
    let caller = caller(&state, &actor, Need::Write).await?;
    let raw = caller.task(&state, &task).await?;
    let id = text(&raw, "id");
    let mut body = Map::new();
    set(&mut body, "url", parsed.as_str());
    if let Some(title) = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        set(&mut body, "title", title);
    }
    let made = caller
        .run(
            &state,
            &Call::post(&["external-link", "task", &id], Value::Object(body)).what("task"),
        )
        .await?;
    live::publish(Change {
        kind: "task.updated",
        project_id: maybe_text(&raw, "projectId"),
        task_id: Some(id),
        reference: None,
        actor_id: caller.person,
    });
    Ok((StatusCode::CREATED, Json(model::link(&made))))
}

#[utoipa::path(delete, path = "/api/v1/tasks/items/{task}/links/{link}", operation_id = "tasks.link_remove", tag = "tasks",
    summary = "Remove a link from a task",
    params(
        ("task" = String, Path, description = "Task id or ref, such as LAU-2"),
        ("link" = String, Path, description = "Link id from the task's links"),
    ),
    responses((status = 204)))]
async fn link_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path((task, link)): Path<(String, String)>,
) -> Result<StatusCode> {
    let caller = caller(&state, &actor, Need::Write).await?;
    let raw = caller.task(&state, &task).await?;
    let id = text(&raw, "id");
    caller
        .run(
            &state,
            &Call::delete(&["external-link", "task", &id, &link]).what("link"),
        )
        .await?;
    audit::record(
        state.db()?.pool(),
        &actor,
        "tasks.link.remove",
        &format!("tasks/items/{id}"),
        &json!({"link": link}),
    )
    .await?;
    live::publish(Change {
        kind: "task.updated",
        project_id: maybe_text(&raw, "projectId"),
        task_id: Some(id),
        reference: None,
        actor_id: caller.person,
    });
    Ok(StatusCode::NO_CONTENT)
}

/// How the task engine is doing.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct EngineStatus {
    /// Tasks is turned on.
    enabled: bool,
    /// The server runs the engine; `false` for an adopted engine, `null` before it first started.
    managed: Option<bool>,
    /// Where the server reaches the engine.
    engine_url: Option<String>,
    /// The engine image a managed engine runs.
    image: &'static str,
    /// The engine answered its health check just now.
    healthy: bool,
    /// The engine workspace every project lives in.
    workspace_id: Option<String>,
    /// People with an engine account.
    people: i64,
    /// People whose engine key the server holds.
    keys: i64,
    /// Projects whose events reach the server.
    hooked_projects: i64,
    /// Where the engine sends events.
    hook_url: Option<String>,
    /// Why the engine is not in step: what failed on the server's last pass, such as a database user
    /// without `CREATEROLE` or `CREATEDB`; `null` once a pass works.
    problem: Option<EngineProblem>,
}

#[utoipa::path(get, path = "/api/v1/tasks/admin/status", operation_id = "tasks.admin_status", tag = "tasks",
    summary = "Show how the task engine is doing (admin)",
    responses((status = 200, body = EngineStatus)))]
async fn admin_status(State(state): State<AppState>, actor: Actor) -> Result<Json<EngineStatus>> {
    actor.require(ADMIN)?;
    let pool = state.db()?.pool();
    let endpoint: Option<Endpoint> = settings::get(pool, ENDPOINT_SETTING).await?;
    let healthy = match &endpoint {
        Some(endpoint) => match Kaneo::new(state.http(), &endpoint.url, &endpoint.origin) {
            Ok(kaneo) => kaneo.healthy().await,
            Err(_) => false,
        },
        None => false,
    };
    let workspace = bridge::workspace(&state).await?;
    let (people, keys) = people::counts(&state).await?;
    let hooked_projects: i64 = sqlx::query_scalar("SELECT count(*) FROM omz.tasks_hooks")
        .fetch_one(pool)
        .await?;
    Ok(Json(EngineStatus {
        enabled: state
            .module(crate::ID)
            .is_some_and(|module| module.state().is_enabled()),
        managed: endpoint.as_ref().map(|endpoint| endpoint.managed),
        engine_url: endpoint.map(|endpoint| endpoint.url),
        image: IMAGE,
        healthy,
        workspace_id: workspace,
        people,
        keys,
        hooked_projects,
        hook_url: hooks::url(&state).await.ok(),
        problem: engines::problem(crate::ID),
    }))
}

#[utoipa::path(post, path = "/api/v1/tasks/admin/sync", operation_id = "tasks.admin_sync", tag = "tasks",
    summary = "Bring the engine's people and project webhooks in line now (admin)",
    description = "The server does this every minute on its own.",
    responses((status = 200, body = Synced)))]
async fn admin_sync(State(state): State<AppState>, actor: Actor) -> Result<Json<Synced>> {
    actor.require(ADMIN)?;
    let bridge = bridge::connect(&state).await?;
    let synced = people::sync(&state, &bridge).await?;
    hooks::reconcile(&state, &bridge).await?;
    Ok(Json(synced))
}

#[cfg(test)]
mod tests {
    use omz_core::{Actor, Error, ListQuery};
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{
        ADMIN, Field, READ, SortOrder, TaskPatch, TaskSort, TasksQuery, WRITE, changes, color_of,
        key_of, key_taken, may_read, may_write, name_of, pending_deletion, relabel, same_workspace,
        slice, slice_or, tasks_call, title_of,
    };
    use crate::kaneo::Call;
    use crate::model::{Directory, Label};

    fn user(roles: &[&str]) -> Actor {
        Actor::User {
            id: Uuid::from_u128(1),
            email: "ada@example.com".to_owned(),
            roles: roles.iter().map(|role| (*role).to_owned()).collect(),
        }
    }

    fn code(error: &Error) -> String {
        error.body().error.code
    }

    fn fields(error: &Error) -> Vec<String> {
        error.body().error.fields.into_keys().collect()
    }

    #[test]
    fn rights_include_the_lesser_ones() {
        for roles in [[READ].as_slice(), &[WRITE], &[ADMIN]] {
            assert!(may_read(&user(roles)).is_ok(), "{roles:?}");
        }
        assert!(may_write(&user(&[WRITE])).is_ok());
        assert!(may_write(&user(&[ADMIN])).is_ok());
        assert!(matches!(
            may_write(&user(&[READ])),
            Err(Error::Forbidden { .. })
        ));
        assert!(matches!(may_read(&user(&[])), Err(Error::Forbidden { .. })));
        assert!(matches!(
            may_read(&Actor::Anonymous),
            Err(Error::Unauthorized)
        ));
    }

    #[test]
    fn keys_are_checked() {
        assert_eq!(key_of(" lau2 ").unwrap(), "LAU2");
        assert_eq!(key_of("ab").unwrap(), "AB");
        assert_eq!(key_of("ABCDEFGHIJ").unwrap(), "ABCDEFGHIJ");
        for wrong in ["", "A", "1AB", "AB-C", "ABCDEFGHIJK"] {
            assert_eq!(code(&key_of(wrong).unwrap_err()), "invalid_key", "{wrong}");
            assert_eq!(fields(&key_of(wrong).unwrap_err()), ["key"], "{wrong}");
        }
    }

    #[test]
    fn names_titles_and_colours_are_checked() {
        assert_eq!(name_of("  Launch ").unwrap(), "Launch");
        assert_eq!(code(&name_of(" ").unwrap_err()), "invalid_name");
        assert_eq!(fields(&name_of(" ").unwrap_err()), ["name"]);
        assert_eq!(title_of(" Ship ").unwrap(), "Ship");
        assert_eq!(code(&title_of("").unwrap_err()), "invalid_title");
        assert_eq!(fields(&title_of("").unwrap_err()), ["title"]);
        assert_eq!(color_of("#3366FF").unwrap(), "#3366ff");
        for wrong in ["3366ff", "#3366f", "#3366fg", "#3366ff0", ""] {
            assert_eq!(
                code(&color_of(wrong).unwrap_err()),
                "invalid_color",
                "{wrong}"
            );
            assert_eq!(fields(&color_of(wrong).unwrap_err()), ["color"], "{wrong}");
        }
    }

    #[test]
    fn sorts_name_the_engine_fields() {
        let sorts = [
            (TaskSort::CreatedAt, "createdAt"),
            (TaskSort::Priority, "priority"),
            (TaskSort::DueDate, "dueDate"),
            (TaskSort::Position, "position"),
            (TaskSort::Title, "title"),
            (TaskSort::Number, "number"),
        ];
        for (sort, field) in sorts {
            assert_eq!(sort.engine(), field);
        }
        assert_eq!(
            (SortOrder::Asc.engine(), SortOrder::Desc.engine()),
            ("asc", "desc")
        );
    }

    #[test]
    fn pages_follow_the_cursor() {
        let all: Vec<u32> = (0..5).collect();
        let first = ListQuery {
            limit: Some(2),
            cursor: None,
        };
        let (page, next) = slice(&all, &first).unwrap();
        assert_eq!(page, [0, 1]);
        let second = ListQuery {
            limit: Some(2),
            cursor: next,
        };
        let (page, next) = slice(&all, &second).unwrap();
        assert_eq!(page, [2, 3]);
        let (page, next) = slice(
            &all,
            &ListQuery {
                limit: Some(2),
                cursor: next,
            },
        )
        .unwrap();
        assert_eq!((page.as_slice(), next), ([4].as_slice(), None));
        let (page, next) = slice(&all, &ListQuery::default()).unwrap();
        assert_eq!((page.len(), next), (5, None));
        let wrong = ListQuery {
            limit: None,
            cursor: Some("!".to_owned()),
        };
        assert_eq!(code(&slice(&all, &wrong).unwrap_err()), "invalid_cursor");
    }

    #[test]
    fn patches_tell_null_from_absent() {
        let patch: TaskPatch =
            serde_json::from_value(json!({"assignee_id": null, "due_date": "2027-01-31"})).unwrap();
        assert_eq!(patch.assignee_id, Field::Null);
        assert_eq!(patch.due_date, Field::Value("2027-01-31".to_owned()));
        assert_eq!(patch.start_date, Field::Absent);
        assert_eq!(patch.label_ids, None);
        assert!(serde_json::from_value::<TaskPatch>(json!({"colour": 1})).is_err());
    }

    fn calls(patch: &TaskPatch, description: Option<&str>, assignee: Option<&str>) -> Vec<String> {
        changes(
            "t1",
            patch,
            description.map(str::to_owned),
            assignee.map(str::to_owned),
        )
        .unwrap()
        .iter()
        .map(Call::line)
        .collect()
    }

    #[test]
    fn patches_become_one_engine_call_per_field() {
        assert_eq!(calls(&TaskPatch::default(), None, None).len(), 0);
        let patch: TaskPatch = serde_json::from_value(json!({
            "title": " New ", "status": "done", "priority": "high",
            "assignee_id": null, "due_date": null, "start_date": "2027-01-02",
        }))
        .unwrap();
        let made = calls(&patch, Some("text"), None);
        assert_eq!(made.len(), 7, "{made:?}");
        let expect = [
            ("task/title/t1", r#""title":"New""#),
            ("task/description/t1", r#""description":"text""#),
            ("task/status/t1", r#""status":"done""#),
            ("task/priority/t1", r#""priority":"high""#),
            ("task/assignee/t1", r#""userId":"""#),
            ("task/due-date/t1", r#""dueDate":"""#),
            ("task/t1", r#""startDate":"2027-01-02T00:00:00.000Z""#),
        ];
        for ((path, body), call) in expect.iter().zip(&made) {
            assert!(
                call.contains(path) && call.contains(body),
                "{call} lacks {path} {body}"
            );
        }
        let assigned: TaskPatch = serde_json::from_value(json!({
            "assignee_id": Uuid::nil(), "due_date": "2027-02-03", "start_date": null,
        }))
        .unwrap();
        let made = calls(&assigned, None, Some("kBob"));
        assert!(
            made.first().unwrap().contains(r#""userId":"kBob""#),
            "{made:?}"
        );
        assert!(made[1].contains(r#""dueDate":"2027-02-03T00:00:00.000Z""#));
        assert!(made[2].contains(r#""startDate":null"#), "{made:?}");
        for (wrong, field) in [
            (json!({"title": " "}), "title"),
            (json!({"due_date": "soon"}), "due_date"),
            (json!({"start_date": "2027-13-01"}), "start_date"),
        ] {
            let patch: TaskPatch = serde_json::from_value(wrong).unwrap();
            assert_eq!(
                fields(&changes("t1", &patch, None, None).unwrap_err()),
                [field]
            );
        }
    }

    #[test]
    fn label_ids_replace_the_set_and_fields_tell_null_from_absent() {
        let patch: TaskPatch =
            serde_json::from_value(json!({"label_ids": ["l1", "l2"], "start_date": null})).unwrap();
        assert_eq!(
            patch.label_ids,
            Some(vec!["l1".to_owned(), "l2".to_owned()])
        );
        assert_eq!(patch.start_date, Field::Null);
        assert!(patch.due_date.is_absent());
        assert!(!patch.start_date.is_absent());
    }

    #[test]
    fn engine_conflicts_on_project_writes_name_the_key() {
        let taken = key_taken("LAU")(Error::Conflict {
            code: "tasks_conflict",
            message: "x".to_owned(),
        });
        assert!(
            matches!(&taken, Error::Conflict { code: "project_key_taken", message } if message.contains("LAU")),
            "{taken:?}"
        );
        let other = key_taken("LAU")(Error::NotFound { what: "project" });
        assert!(matches!(other, Error::NotFound { what: "project" }));
    }

    #[test]
    fn only_the_one_workspace_is_known() {
        assert!(same_workspace("w1", None).is_ok());
        assert!(same_workspace("w1", Some("w1")).is_ok());
        assert!(matches!(
            same_workspace("w1", Some("w2")),
            Err(Error::NotFound { what: "workspace" })
        ));
    }

    #[test]
    fn lists_without_a_limit_take_the_given_one() {
        let all: Vec<u32> = (0..250).collect();
        let (page, next) = slice_or(&all, &ListQuery::default(), 200).unwrap();
        assert_eq!((page.len(), page.last()), (200, Some(&199)));
        let rest = ListQuery {
            limit: None,
            cursor: next,
        };
        let (page, next) = slice_or(&all, &rest, 200).unwrap();
        assert_eq!((page.len(), next), (50, None));
        let (page, _) = slice_or(
            &all,
            &ListQuery {
                limit: Some(3),
                cursor: None,
            },
            200,
        )
        .unwrap();
        assert_eq!(page, [0, 1, 2]);
    }

    fn query(text: Value) -> TasksQuery {
        serde_json::from_value(text).unwrap()
    }

    #[test]
    fn task_lists_ask_the_engine_for_one_filtered_page() {
        let directory = Directory::new([(Uuid::from_u128(0xb0b), "kBob".to_owned())]);
        let line = |text: Value, page: u32| {
            tasks_call("p1", &query(text), page, &directory)
                .unwrap()
                .map(|call| format!("{} {}", call.line(), call.pairs()))
        };
        let plain = line(json!({}), 1).unwrap();
        assert!(plain.starts_with("GET task/tasks/p1"), "{plain}");
        assert!(
            plain.contains(r#"("page", "1")"#) && plain.contains(r#"("limit", "50")"#),
            "{plain}"
        );
        let full = line(
            json!({
                "status": "done", "priority": "high", "assignee_id": Uuid::from_u128(0xb0b),
                "due_before": "2027-02-01", "due_after": "2027-01-01", "sort": "due_date",
                "order": "desc", "limit": 500,
            }),
            3,
        )
        .unwrap();
        for part in [
            r#"("page", "3")"#,
            r#"("limit", "100")"#,
            r#"("status", "done")"#,
            r#"("priority", "high")"#,
            r#"("assigneeId", "kBob")"#,
            r#"("dueBefore", "2027-02-01T00:00:00.000Z")"#,
            r#"("dueAfter", "2027-01-01T00:00:00.000Z")"#,
            r#"("sortBy", "dueDate")"#,
            r#"("sortOrder", "desc")"#,
        ] {
            assert!(full.contains(part), "{full} lacks {part}");
        }
        assert_eq!(line(json!({"assignee_id": Uuid::from_u128(7)}), 1), None);
        assert!(tasks_call("p1", &query(json!({"due_before": "soon"})), 1, &directory).is_err());
    }

    #[test]
    fn task_label_copies_take_the_picked_label_ids() {
        let label = |id: &str, name: &str| Label {
            id: id.to_owned(),
            name: name.to_owned(),
            color: "#ff0000".to_owned(),
            task_count: None,
        };
        let mut on_task = vec![label("copy1", "bug"), label("copy2", "gone")];
        relabel(&mut on_task, &[label("ws1", "bug"), label("ws2", "ui")]);
        assert_eq!(on_task, [label("ws1", "bug"), label("copy2", "gone")]);
    }

    #[test]
    fn only_a_pending_deletion_asks_for_another_round() {
        assert!(pending_deletion(
            &json!({"id": "l1", "pendingDeletion": true})
        ));
        for done in [
            json!({"id": "l1"}),
            json!({"id": "l1", "pendingDeletion": false}),
            json!({"id": "l1", "pendingDeletion": "true"}),
            Value::Null,
        ] {
            assert!(!pending_deletion(&done), "{done}");
        }
    }
}
