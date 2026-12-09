use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, ListQuery, Page, Result, audit};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::error::ErrorKind;
use sqlx::types::Json as Stored;
use sqlx::{AssertSqlSafe, PgConnection, PgExecutor};
use utoipa::ToSchema;
use utoipa::openapi::OpenApi;
use uuid::Uuid;

use super::describe::typescript;
use super::migrate::{self, Change};
use super::openapi::document;
use super::spec::{ApiSpec, Issue, is_slug, table};
use crate::body::Body;
use crate::error::invalid_spec;
use crate::paged::Paged;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum ApiStatus {
    Live,
    Archived,
}

/// A config API as stored: its current spec and revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, sqlx::FromRow)]
pub struct ApiDetail {
    pub slug: String,
    pub status: ApiStatus,
    pub revision: i64,
    #[sqlx(json)]
    pub spec: ApiSpec,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct NewApi {
    /// `^[a-z][a-z0-9-]{0,29}$`; the records live at `/api/v1/x/<slug>`.
    pub slug: String,
    pub spec: ApiSpec,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ApiUpdate {
    pub spec: ApiSpec,
    #[serde(default)]
    pub note: String,
    /// The revision this update was made from; a newer stored one is a `409 stale_revision`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    /// Stored fields the spec removes whose columns and data may be deleted.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub drop: Vec<String>,
}

/// The saved API and the schema changes the save made.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Saved {
    pub api: ApiDetail,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ValidateBody {
    pub slug: String,
    pub spec: Value,
    #[serde(default)]
    pub drop: Vec<String>,
}

/// What saving the spec would do: its problems, or the schema changes.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Validation {
    pub ok: bool,
    pub issues: Vec<Issue>,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, sqlx::FromRow)]
pub struct Revision {
    pub revision: i64,
    pub spec: Value,
    pub changes: Value,
    pub note: String,
    pub actor_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeleteMode {
    /// Hide the API and keep its table and records.
    #[default]
    Archive,
    /// Drop the table and every record (admin).
    Purge,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub(crate) struct DeleteQuery {
    #[serde(default)]
    mode: DeleteMode,
}

const SELECT: &str =
    "SELECT slug, status, revision, spec, created_at, updated_at FROM omz.platform_apis";

fn may_read(actor: &Actor, slug: &str) -> Result<()> {
    if actor.can("platform:read") {
        return Ok(());
    }
    actor.require(&format!("x.{slug}:read"))
}

async fn detail(conn: impl PgExecutor<'_>, slug: &str) -> Result<ApiDetail> {
    let row = sqlx::query_as::<_, ApiDetail>(AssertSqlSafe(format!("{SELECT} WHERE slug = $1")))
        .bind(slug)
        .fetch_optional(conn)
        .await?;
    row.ok_or(Error::NotFound { what: "api" })
}

fn spec_error(issues: &[Issue]) -> Error {
    let text: Vec<String> = issues
        .iter()
        .map(|i| format!("{}: {}", i.path, i.reason))
        .collect();
    invalid_spec("spec", &text.join("; "))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Expect {
    New,
    Existing(Option<i64>),
}

/// Checks `spec` against the stored one and plans the table changes.
async fn plan(
    conn: &mut PgConnection,
    slug: &str,
    spec: &ApiSpec,
    drop: &[String],
) -> Result<(Option<ApiDetail>, Result<Vec<Change>, Vec<Issue>>)> {
    let stored = sqlx::query_as::<_, ApiDetail>(AssertSqlSafe(format!(
        "{SELECT} WHERE slug = $1 FOR UPDATE"
    )))
    .bind(slug)
    .fetch_optional(&mut *conn)
    .await?;
    let live: Vec<String> =
        sqlx::query_scalar("SELECT slug FROM omz.platform_apis WHERE status = 'live'")
            .fetch_all(&mut *conn)
            .await?;
    let issues = spec.issues(&|to| to == slug || live.iter().any(|s| s == to));
    if !issues.is_empty() {
        return Ok((stored, Err(issues)));
    }
    let changes = migrate::plan(stored.as_ref().map(|s| &s.spec), spec, drop);
    Ok((stored, changes))
}

async fn apply(conn: &mut PgConnection, slug: &str, changes: &[Change]) -> Result<()> {
    for change in changes {
        let done = sqlx::query(AssertSqlSafe(change.ddl(slug)))
            .execute(&mut *conn)
            .await;
        if let (Err(error), Change::CreateUnique { name, .. }) = (&done, change)
            && error
                .as_database_error()
                .is_some_and(|db| db.kind() == ErrorKind::UniqueViolation)
        {
            return Err(invalid_spec(
                &format!("rules.unique.{name}"),
                "stored records already share values of these fields; change them first",
            ));
        }
        done?;
        match change {
            Change::RenameColumn { from, to } => {
                sqlx::query(
                    "UPDATE omz.platform_sequences SET field = $3 WHERE slug = $1 AND field = $2",
                )
                .bind(slug)
                .bind(from)
                .bind(to)
                .execute(&mut *conn)
                .await?;
            }
            Change::DropColumn { field } => {
                sqlx::query("DELETE FROM omz.platform_sequences WHERE slug = $1 AND field = $2")
                    .bind(slug)
                    .bind(field)
                    .execute(&mut *conn)
                    .await?;
            }
            Change::CreateTable
            | Change::AddColumn { .. }
            | Change::CreateUnique { .. }
            | Change::DropUnique { .. } => {}
        }
    }
    Ok(())
}

async fn save(
    state: &AppState,
    actor: &Actor,
    slug: &str,
    update: ApiUpdate,
    expect: Expect,
) -> Result<Saved> {
    let mut tx = state.db()?.pool().begin().await?;
    let (stored, changes) = plan(&mut tx, slug, &update.spec, &update.drop).await?;
    match (expect, &stored) {
        (Expect::New, Some(_)) => {
            return Err(Error::Conflict {
                code: "api_exists",
                message: format!("an API with the slug {slug} exists"),
            });
        }
        (Expect::Existing(_), None) => return Err(Error::NotFound { what: "api" }),
        (Expect::Existing(Some(base)), Some(stored)) if stored.revision != base => {
            return Err(Error::Conflict {
                code: "stale_revision",
                message: format!("the API is at revision {}, not {base}", stored.revision),
            });
        }
        (Expect::New, None) | (Expect::Existing(_), Some(_)) => {}
    }
    let changes = changes.map_err(|issues| spec_error(&issues))?;
    apply(&mut tx, slug, &changes).await?;
    let person = actor.person();
    let api = sqlx::query_as::<_, ApiDetail>(
        "INSERT INTO omz.platform_apis AS a (slug, status, spec, revision, updated_by) VALUES ($1, 'live', $2, 1, $3) \
         ON CONFLICT (slug) DO UPDATE SET status = 'live', spec = EXCLUDED.spec, revision = a.revision + 1, \
         updated_at = now(), updated_by = EXCLUDED.updated_by \
         RETURNING slug, status, revision, spec, created_at, updated_at",
    )
    .bind(slug)
    .bind(Stored(&update.spec))
    .bind(person)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO omz.platform_api_revisions (slug, revision, spec, changes, note, actor_id) VALUES ($1, $2, $3, $4, $5, $6)")
        .bind(slug)
        .bind(api.revision)
        .bind(Stored(&update.spec))
        .bind(Stored(&changes))
        .bind(&update.note)
        .bind(person)
        .execute(&mut *tx)
        .await?;
    let verb = if stored.is_some() { "update" } else { "create" };
    let data = json!({ "revision": api.revision, "changes": changes, "note": update.note });
    audit::record(
        &mut *tx,
        actor,
        &format!("platform.api.{verb}"),
        &format!("platform/apis/{slug}"),
        &data,
    )
    .await?;
    tx.commit().await?;
    Ok(Saved { api, changes })
}

#[utoipa::path(get, path = "/api/v1/platform/apis", tag = "platform", operation_id = "platform.apis.list",
    summary = "List config APIs, archived ones included",
    params(("limit" = Option<u32>, Query), ("cursor" = Option<String>, Query)),
    responses((status = 200, body = Paged<ApiDetail>)))]
pub(crate) async fn list(
    State(state): State<AppState>,
    actor: Actor,
    Query(page): Query<ListQuery>,
) -> Result<Json<Paged<ApiDetail>>> {
    actor.require("platform:read")?;
    let after: Option<String> = page.cursor_key()?;
    let rows = sqlx::query_as::<_, ApiDetail>(AssertSqlSafe(format!(
        "{SELECT} WHERE $1::text IS NULL OR slug > $1 ORDER BY slug LIMIT $2"
    )))
    .bind(after)
    .bind(page.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    Ok(Json(
        Page::from_rows(rows, &page, |api| api.slug.clone())?.into(),
    ))
}

#[utoipa::path(get, path = "/api/v1/platform/apis/{slug}", tag = "platform", operation_id = "platform.apis.get",
    summary = "Get a config API's spec", params(("slug" = String, Path)), responses((status = 200, body = ApiDetail)))]
pub(crate) async fn get(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<Json<ApiDetail>> {
    may_read(&actor, &slug)?;
    Ok(Json(detail(state.db()?.pool(), &slug).await?))
}

#[utoipa::path(post, path = "/api/v1/platform/apis", tag = "platform", operation_id = "platform.apis.create",
    summary = "Create a config API and its table", request_body = NewApi, responses((status = 201, body = Saved)))]
pub(crate) async fn create(
    State(state): State<AppState>,
    actor: Actor,
    Body(new): Body<NewApi>,
) -> Result<(StatusCode, Json<Saved>)> {
    actor.require("platform:write")?;
    if !is_slug(&new.slug) {
        return Err(invalid_spec("slug", "must match ^[a-z][a-z0-9-]{0,29}$"));
    }
    let update = ApiUpdate {
        spec: new.spec,
        note: new.note,
        revision: None,
        drop: Vec::new(),
    };
    let saved = save(&state, &actor, &new.slug, update, Expect::New).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

#[utoipa::path(put, path = "/api/v1/platform/apis/{slug}", tag = "platform", operation_id = "platform.apis.update",
    summary = "Save a new revision of a config API's spec and migrate its table (restores an archived API)",
    params(("slug" = String, Path)), request_body = ApiUpdate, responses((status = 200, body = Saved)))]
pub(crate) async fn update(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Body(update): Body<ApiUpdate>,
) -> Result<Json<Saved>> {
    actor.require("platform:write")?;
    let base = update.revision;
    Ok(Json(
        save(&state, &actor, &slug, update, Expect::Existing(base)).await?,
    ))
}

#[utoipa::path(post, path = "/api/v1/platform/apis/_validate", tag = "platform", operation_id = "platform.apis.validate",
    summary = "Check a spec and show the table changes saving it would make, without saving",
    request_body = ValidateBody, responses((status = 200, body = Validation)))]
pub(crate) async fn validate(
    State(state): State<AppState>,
    actor: Actor,
    Body(body): Body<ValidateBody>,
) -> Result<Json<Validation>> {
    actor.require("platform:write")?;
    let spec: ApiSpec = match serde_json::from_value(body.spec) {
        Ok(spec) => spec,
        Err(error) => {
            let issue = Issue {
                path: "spec".into(),
                reason: error.to_string(),
            };
            return Ok(Json(Validation {
                ok: false,
                issues: vec![issue],
                changes: Vec::new(),
            }));
        }
    };
    let mut tx = state.db()?.pool().begin().await?;
    let (_, planned) = plan(&mut tx, &body.slug, &spec, &body.drop).await?;
    tx.rollback().await?;
    let mut validation = match planned {
        Ok(changes) => Validation {
            ok: true,
            issues: Vec::new(),
            changes,
        },
        Err(issues) => Validation {
            ok: false,
            issues,
            changes: Vec::new(),
        },
    };
    if !is_slug(&body.slug) {
        validation.ok = false;
        validation.issues.insert(
            0,
            Issue {
                path: "slug".into(),
                reason: "must match ^[a-z][a-z0-9-]{0,29}$".into(),
            },
        );
    }
    Ok(Json(validation))
}

#[utoipa::path(delete, path = "/api/v1/platform/apis/{slug}", tag = "platform", operation_id = "platform.apis.delete",
    summary = "Archive a config API (keeps its records), or purge it with ?mode=purge (admin; drops its table)",
    params(("slug" = String, Path), ("mode" = Option<DeleteMode>, Query, description = "archive (default) or purge")), responses((status = 204, description = "Archived or purged")))]
pub(crate) async fn delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Query(query): Query<DeleteQuery>,
) -> Result<StatusCode> {
    actor.require(match query.mode {
        DeleteMode::Archive => "platform:write",
        DeleteMode::Purge => "platform:admin",
    })?;
    let mut tx = state.db()?.pool().begin().await?;
    let found: Option<String> =
        sqlx::query_scalar("SELECT slug FROM omz.platform_apis WHERE slug = $1 FOR UPDATE")
            .bind(&slug)
            .fetch_optional(&mut *tx)
            .await?;
    if found.is_none() {
        return Err(Error::NotFound { what: "api" });
    }
    let verb = match query.mode {
        DeleteMode::Archive => {
            sqlx::query("UPDATE omz.platform_apis SET status = 'archived', updated_at = now(), updated_by = $2 WHERE slug = $1")
                .bind(&slug)
                .bind(actor.person())
                .execute(&mut *tx)
                .await?;
            "archive"
        }
        DeleteMode::Purge => {
            sqlx::query(AssertSqlSafe(format!(
                "DROP TABLE IF EXISTS {}",
                table(&slug)
            )))
            .execute(&mut *tx)
            .await?;
            sqlx::query("DELETE FROM omz.platform_apis WHERE slug = $1")
                .bind(&slug)
                .execute(&mut *tx)
                .await?;
            "purge"
        }
    };
    audit::record(
        &mut *tx,
        &actor,
        &format!("platform.api.{verb}"),
        &format!("platform/apis/{slug}"),
        &json!({}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/platform/apis/{slug}/revisions", tag = "platform", operation_id = "platform.apis.revisions",
    summary = "List the saved revisions of a config API, newest first",
    params(("slug" = String, Path), ("limit" = Option<u32>, Query), ("cursor" = Option<String>, Query)),
    responses((status = 200, body = Paged<Revision>)))]
pub(crate) async fn revisions(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Query(page): Query<ListQuery>,
) -> Result<Json<Paged<Revision>>> {
    actor.require("platform:read")?;
    let pool = state.db()?.pool();
    detail(pool, &slug).await?;
    let before: Option<i64> = page.cursor_key()?;
    let rows = sqlx::query_as::<_, Revision>(
        "SELECT revision, spec, changes, note, actor_id, created_at FROM omz.platform_api_revisions \
         WHERE slug = $1 AND ($2::bigint IS NULL OR revision < $2) ORDER BY revision DESC LIMIT $3",
    )
    .bind(&slug)
    .bind(before)
    .bind(page.fetch())
    .fetch_all(pool)
    .await?;
    Ok(Json(Page::from_rows(rows, &page, |r| r.revision)?.into()))
}

#[utoipa::path(get, path = "/api/v1/platform/apis/{slug}/openapi.json", tag = "platform", operation_id = "platform.apis.openapi",
    summary = "The OpenAPI document of a config API's routes", params(("slug" = String, Path)),
    responses((status = 200, description = "OpenAPI 3.1 document", content_type = "application/json")))]
pub(crate) async fn openapi(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<Json<OpenApi>> {
    may_read(&actor, &slug)?;
    let api = detail(state.db()?.pool(), &slug).await?;
    Ok(Json(document([(api.slug.as_str(), &api.spec)])?))
}

#[utoipa::path(get, path = "/api/v1/platform/apis/{slug}/types.ts", tag = "platform", operation_id = "platform.apis.types",
    summary = "TypeScript types of a config API's records and bodies", params(("slug" = String, Path)),
    responses((status = 200, description = "TypeScript source", content_type = "text/plain")))]
pub(crate) async fn types(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<impl IntoResponse> {
    may_read(&actor, &slug)?;
    let api = detail(state.db()?.pool(), &slug).await?;
    Ok((
        [(CONTENT_TYPE, "text/plain; charset=utf-8")],
        typescript(&api.slug, &api.spec),
    ))
}

/// The `OpenAPI` document of every live config API.
pub(crate) async fn live_document(state: &AppState) -> Result<OpenApi> {
    let rows: Vec<(String, Stored<ApiSpec>)> = sqlx::query_as(
        "SELECT slug, spec FROM omz.platform_apis WHERE status = 'live' ORDER BY slug",
    )
    .fetch_all(state.db()?.pool())
    .await?;
    document(
        rows.iter()
            .map(|(slug, Stored(spec))| (slug.as_str(), spec)),
    )
}
