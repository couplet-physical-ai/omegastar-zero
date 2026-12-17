//! Templates: global ones (server admins write them, everyone uses them) and space ones (space admins write them,
//! the space's viewers use them). A page made from a template starts from its content.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::Page;
use omz_core::{AppState, Error, Result};
use omz_docmodel::Doc;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::types::Json as SqlJson;
use sqlx::{FromRow, PgConnection};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, SpaceAccess};
use crate::db::{self, Tx};
use crate::error::{id_taken, level_required, page_not_found, space_not_found};
use crate::me::SpaceRef;
use crate::moves::lock::busy;
use crate::page_reads::{Paged, PersonRef};
use crate::pages::{self, DocPage, Format, NewPage, lenient, parse, prepare};
use crate::spaces::v7;
use crate::widen::{self, Audience};

/// A template; `content` only when one is read.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = DocsTemplate)]
pub struct Template {
    pub id: Uuid,
    /// Null for a global template.
    pub space: Option<SpaceRef>,
    pub slug: Option<String>,
    pub name: String,
    pub description: String,
    pub icon: Option<String>,
    pub category: String,
    pub created_by: Option<PersonRef>,
    pub updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub content: Option<Value>,
}

/// A new template: content as JSON, Markdown, or copied from a page.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsNewTemplate)]
pub struct NewTemplate {
    pub id: Option<Uuid>,
    /// The space it belongs to; absent = a global template (server admins).
    pub space_key: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub category: Option<String>,
    #[schema(value_type = Option<Object>)]
    pub content: Option<Value>,
    pub markdown: Option<String>,
    /// Take the content of this page (edit on it).
    pub from_page_id: Option<Uuid>,
    /// Save it even though more people could read the page's text (admin on the page).
    pub widen: Option<bool>,
    /// Check only: answers 200 {"widens"} without writing.
    pub dry_run: Option<bool>,
}

/// Template fields to change; absent fields stay.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsTemplatePatch)]
pub struct TemplatePatch {
    pub name: Option<String>,
    pub description: Option<String>,
    /// An empty string clears it.
    pub icon: Option<String>,
    pub category: Option<String>,
    #[schema(value_type = Option<Object>)]
    pub content: Option<Value>,
    pub markdown: Option<String>,
}

/// Where a page made from a template goes.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsUseTemplate)]
pub struct UseTemplate {
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub after_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    pub title: Option<String>,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct TemplateFilter {
    /// Also list this space's templates (its key).
    pub space: Option<String>,
    pub category: Option<String>,
}

/// One page of templates.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTemplatePage)]
pub struct TemplatePage {
    pub items: Vec<Template>,
    pub next_cursor: Option<String>,
}

/// What a dry run found.
#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[schema(as = DocsTemplateWidens)]
pub struct Widens {
    pub widens: bool,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum Created {
    Written(Box<Template>),
    Checked(Widens),
}

#[derive(FromRow)]
struct Row {
    id: Uuid,
    space_id: Option<Uuid>,
    space_key: Option<String>,
    space_name: Option<String>,
    space_icon: Option<String>,
    slug: Option<String>,
    name: String,
    description: String,
    icon: Option<String>,
    category: String,
    created_by: Option<SqlJson<PersonRef>>,
    updated_at: DateTime<Utc>,
    space_level: i16,
}

const SELECT: &str = "SELECT t.id, t.space_id, s.key AS space_key, s.name AS space_name, s.icon AS space_icon, \
    t.slug, t.name, t.description, t.icon, t.category, omz.docs_person_json(t.created_by) AS created_by, \
    t.updated_at, coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 \
      AS space_level \
    FROM omz.docs_templates t LEFT JOIN omz.docs_spaces s ON s.id = t.space_id";

fn template(r: Row, content: Option<Value>) -> Template {
    let space = match (r.space_id, r.space_key, r.space_name) {
        (Some(id), Some(key), Some(name)) => Some(SpaceRef {
            id,
            key,
            name,
            icon: r.space_icon,
        }),
        _ => None,
    };
    Template {
        id: r.id,
        space,
        slug: r.slug,
        name: r.name,
        description: r.description,
        icon: r.icon,
        category: r.category,
        created_by: r.created_by.map(|j| j.0),
        updated_at: r.updated_at,
        content,
    }
}

/// Unknown, deleted, or in a space the caller cannot view: one answer.
pub fn not_found() -> Error {
    Error::NotFound { what: "template" }
}

fn super_only(c: &Caller) -> Result<()> {
    if c.super_admin() {
        Ok(())
    } else {
        Err(Error::Forbidden {
            permission: "admin".to_owned(),
        })
    }
}

/// Global templates go anywhere; a space template needs view of its space, and admin there to leave it.
pub fn decide(
    c: &Caller,
    space: Option<Uuid>,
    space_level: i16,
    target: Option<Uuid>,
) -> Result<()> {
    let Some(own) = space else {
        return Ok(());
    };
    let (level, _) = acl::effective(c, space_level, space_level);
    if level.is_none() {
        return Err(not_found());
    }
    if target.is_some_and(|t| t != own) && level < Some(Level::Admin) {
        return Err(level_required(Level::Admin));
    }
    Ok(())
}

async fn visible(conn: &mut PgConnection, c: &Caller, id: Uuid, lock: &str) -> Result<Row> {
    let sql = format!(
        "{SELECT} WHERE t.id = $1 AND t.deleted_at IS NULL \
           AND (t.space_id IS NULL OR (s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3))) {lock}"
    );
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(id)
        .bind(c.keys())
        .bind(c.person_id())
        .fetch_optional(conn)
        .await?
        .ok_or_else(not_found)?;
    decide(c, row.space_id, row.space_level, None)?;
    Ok(row)
}

/// The space of template `id`, so a page insert can take that space's tree lock too.
pub async fn space_of(state: &AppState, id: Option<Uuid>) -> Result<Option<Uuid>> {
    let Some(id) = id else {
        return Ok(None);
    };
    Ok(sqlx::query_scalar(
        "SELECT space_id FROM omz.docs_templates WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?
    .flatten())
}

/// Template `id`'s content as `c` may use it in space `target`, read inside the page insert's transaction.
pub async fn use_in(tx: &mut Tx, c: &Caller, id: Uuid, target: &SpaceAccess) -> Result<Doc> {
    let row: (Option<Uuid>, Value, i16) = sqlx::query_as(
        "SELECT t.space_id, t.content_json, \
                coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 \
         FROM omz.docs_templates t LEFT JOIN omz.docs_spaces s ON s.id = t.space_id \
         WHERE t.id = $1 AND t.deleted_at IS NULL \
           AND (t.space_id IS NULL OR (s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3))) \
         FOR SHARE OF t",
    )
    .bind(id)
    .bind(c.keys())
    .bind(c.person_id())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(not_found)?;
    decide(c, row.0, row.2, Some(target.space_id))?;
    Ok(lenient(row.1))
}

#[utoipa::path(get, path = "/api/v1/docs/templates", operation_id = "docs.templates_list", tag = "docs",
    summary = "List templates",
    description = "List the global templates, plus with space (a key) that space's templates (view on it), newest \
first, without content (docs.template_get reads it). category filters (meeting-notes, decision, how-to, ...). \
Paged with limit (1-200) and cursor. 404 not_found for a space you cannot view.",
    params(Paged, TemplateFilter), responses((status = 200, body = TemplatePage)))]
async fn templates_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<Paged>,
    Query(f): Query<TemplateFilter>,
) -> Result<Json<TemplatePage>> {
    caller.read()?;
    let q = q.list();
    let space = match f.space.as_deref() {
        Some(key) => {
            let s = acl::space(&state, &caller, key).await?;
            if s.level.is_none() {
                return Err(space_not_found());
            }
            Some(s.space_id)
        }
        None => None,
    };
    let before = q.cursor_key::<Uuid>()?.unwrap_or(Uuid::max());
    let sql = format!(
        "{SELECT} WHERE t.deleted_at IS NULL AND (t.space_id IS NULL OR t.space_id = $1) \
           AND ($3::text IS NULL OR t.category = $3) AND t.id < $4 ORDER BY t.id DESC LIMIT $5"
    );
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(space)
        .bind(caller.keys())
        .bind(f.category.as_deref())
        .bind(before)
        .bind(q.fetch())
        .fetch_all(state.db()?.pool())
        .await?;
    let items: Vec<Template> = rows.into_iter().map(|r| template(r, None)).collect();
    let page = Page::from_rows(items, &q, |t| t.id)?;
    Ok(Json(TemplatePage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

#[utoipa::path(get, path = "/api/v1/docs/templates/{id}", operation_id = "docs.template_get", tag = "docs",
    summary = "Get a template with its content",
    description = "Get template id with its content (ProseMirror JSON). A space template needs view on its space; \
404 not_found when it is unknown, deleted or in a space you cannot view.",
    params(("id" = Uuid, Path)), responses((status = 200, body = Template)))]
async fn template_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Template>> {
    caller.read()?;
    read(&state, &caller, id).await.map(Json)
}

async fn read(state: &AppState, c: &Caller, id: Uuid) -> Result<Template> {
    let mut conn = state.db()?.pool().acquire().await?;
    let row = visible(&mut conn, c, id, "").await?;
    let json: Value =
        sqlx::query_scalar("SELECT content_json FROM omz.docs_templates WHERE id = $1")
            .bind(id)
            .fetch_one(&mut *conn)
            .await?;
    Ok(template(row, Some(lenient(json).to_json())))
}

fn bounded(field: &'static str, v: &str, max: usize) -> Result<String> {
    let v = v.trim();
    if v.is_empty() || v.chars().count() > max {
        return Err(Error::field(
            "docs_template_invalid",
            field,
            format!("Use 1 to {max} characters"),
        ));
    }
    Ok(v.to_owned())
}

fn check_fields(
    name: Option<&str>,
    desc: Option<&str>,
    icon: Option<&str>,
    cat: Option<&str>,
) -> Result<()> {
    if let Some(n) = name {
        bounded("name", n, 200)?;
    }
    if let Some(c) = cat {
        bounded("category", c, 64)?;
    }
    if desc.is_some_and(|d| d.chars().count() > 2000) {
        return Err(Error::field(
            "docs_template_invalid",
            "description",
            "Use at most 2000 characters",
        ));
    }
    if icon.is_some_and(|i| i.chars().count() > 64) {
        return Err(Error::field(
            "docs_template_invalid",
            "icon",
            "Use at most 64 characters",
        ));
    }
    Ok(())
}

fn body_doc(content: Option<Value>, markdown: Option<String>) -> Result<Option<Doc>> {
    match (content, markdown) {
        (Some(_), Some(_)) => Err(Error::BadRequest {
            code: "docs_template_invalid",
            message: "send content or markdown, not both".to_owned(),
        }),
        (Some(v), None) => parse(Format::Json, v).map(Some),
        (None, Some(m)) => parse(Format::Markdown, Value::String(m)).map(Some),
        (None, None) => Ok(None),
    }
}

#[utoipa::path(post, path = "/api/v1/docs/templates", operation_id = "docs.template_create", tag = "docs",
    summary = "Create a template from JSON, Markdown or a page",
    description = "Create a template in space_key (space admins) or, without it, a global one (server admins): \
name (1-200), description (up to 2000), icon, category (default general), and content as ProseMirror JSON, \
markdown, or from_page_id (edit on that page; its current content). From a page, when the template's audience \
(the space's viewers, or everyone for a global template) could read more than the page, the create is refused with \
409 docs_template_widens: send widen: true (admin on the page) to save it anyway. dry_run: true answers 200 \
{\"widens\": bool} without writing. Answers 201 with the template.",
    request_body = NewTemplate, responses((status = 201, body = Template), (status = 200, body = Widens)))]
async fn template_create(
    State(state): State<AppState>,
    caller: Caller,
    Json(b): Json<NewTemplate>,
) -> Result<(StatusCode, Json<Created>)> {
    caller.write()?;
    check_fields(
        Some(&b.name),
        b.description.as_deref(),
        b.icon.as_deref(),
        b.category.as_deref(),
    )?;
    let own = body_doc(b.content.clone(), b.markdown.clone())?;
    if own.is_some() && b.from_page_id.is_some() {
        return Err(Error::BadRequest {
            code: "docs_template_invalid",
            message: "send content, markdown or from_page_id, not several".to_owned(),
        });
    }
    let space = if let Some(key) = b.space_key.as_deref() {
        let s = acl::space(&state, &caller, key).await?;
        s.require(Level::Admin)?;
        Some(s)
    } else {
        super_only(&caller)?;
        None
    };
    let id = v7(b.id)?;
    let mut tx = db::begin(&state).await?;
    let (doc, widens) = match b.from_page_id {
        Some(page) => from_page(&mut tx, &caller, page, space.as_ref(), &b).await?,
        None => (own.unwrap_or_else(Doc::empty), false),
    };
    if b.dry_run == Some(true) {
        tx.rollback().await?;
        return Ok((StatusCode::OK, Json(Created::Checked(Widens { widens }))));
    }
    let p = prepare(&doc)?;
    let inserted = sqlx::query(
        "INSERT INTO omz.docs_templates (id, space_id, name, description, icon, category, content_json, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(space.as_ref().map(|s| s.space_id))
    .bind(b.name.trim())
    .bind(b.description.as_deref().unwrap_or_default())
    .bind(b.icon.as_deref().filter(|i| !i.is_empty()))
    .bind(b.category.as_deref().map_or("general", str::trim))
    .bind(&p.json)
    .bind(caller.person_id())
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(id_taken());
    }
    let mut data = Map::new();
    data.insert("widens".to_owned(), Value::Bool(widens));
    db::audit(
        &mut tx,
        &caller,
        "docs.template_created",
        &format!("template:{id}"),
        data,
    )
    .await?;
    tx.commit().await?;
    let t = read(&state, &caller, id).await?;
    Ok((StatusCode::CREATED, Json(Created::Written(Box::new(t)))))
}

async fn from_page(
    tx: &mut Tx,
    c: &Caller,
    page: Uuid,
    space: Option<&SpaceAccess>,
    b: &NewTemplate,
) -> Result<(Doc, bool)> {
    let a = acl::page_in(tx, c, page).await?;
    a.require(Level::Edit)?;
    let from = widen::page_readers(tx, page)
        .await?
        .ok_or_else(page_not_found)?;
    let to = match space {
        Some(s) => Audience::Readers(
            widen::space_readers(tx, s.space_id)
                .await?
                .ok_or_else(not_found)?,
        ),
        None => Audience::Everyone,
    };
    let widens = !widen::added(tx, from, to).await?.is_empty();
    if b.dry_run != Some(true) {
        let admin = a.require(Level::Admin).map(|_| ());
        let refused = widen::refused(
            "docs_template_widens",
            "template",
            "An admin of the page can send widen: true to save it anyway.",
        );
        widen::allow(admin, widens, b.widen == Some(true), refused)?;
    }
    let json: Value = sqlx::query_scalar("SELECT content_json FROM omz.docs_pages WHERE id = $1")
        .bind(page)
        .fetch_one(&mut **tx)
        .await?;
    Ok((lenient(json), widens))
}

fn may_write(c: &Caller, row: &Row) -> Result<()> {
    if row.space_id.is_none() {
        return super_only(c);
    }
    let (level, _) = acl::effective(c, row.space_level, row.space_level);
    if level < Some(Level::Admin) {
        return Err(level_required(Level::Admin));
    }
    Ok(())
}

#[utoipa::path(patch, path = "/api/v1/docs/templates/{id}", operation_id = "docs.template_update", tag = "docs",
    summary = "Change a template",
    description = "Change template id (space admins for a space template, server admins for a global one): name, \
description, icon (empty string clears), category, and content as ProseMirror JSON or markdown (not both). \
Absent fields stay. Pages already made from it do not change. 403 docs_level_required below admin.",
    params(("id" = Uuid, Path)), request_body = TemplatePatch, responses((status = 200, body = Template)))]
async fn template_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(p): Json<TemplatePatch>,
) -> Result<Json<Template>> {
    caller.write()?;
    check_fields(
        p.name.as_deref(),
        p.description.as_deref(),
        p.icon.as_deref(),
        p.category.as_deref(),
    )?;
    let doc = body_doc(p.content, p.markdown)?
        .map(|d| prepare(&d))
        .transpose()?;
    let mut tx = db::begin(&state).await?;
    let row = visible(&mut tx, &caller, id, "FOR UPDATE OF t").await?;
    may_write(&caller, &row)?;
    sqlx::query(
        "UPDATE omz.docs_templates SET name = coalesce(btrim($2), name), description = coalesce($3, description), \
           icon = CASE WHEN $4::text IS NULL THEN icon ELSE nullif($4, '') END, \
           category = coalesce(btrim($5), category), content_json = coalesce($6, content_json) WHERE id = $1",
    )
    .bind(id)
    .bind(p.name.as_deref())
    .bind(p.description.as_deref())
    .bind(p.icon.as_deref())
    .bind(p.category.as_deref())
    .bind(doc.map(|d| d.json))
    .execute(&mut *tx)
    .await?;
    db::audit(
        &mut tx,
        &caller,
        "docs.template_updated",
        &format!("template:{id}"),
        Map::new(),
    )
    .await?;
    tx.commit().await?;
    read(&state, &caller, id).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/templates/{id}", operation_id = "docs.template_delete", tag = "docs",
    summary = "Delete a template",
    description = "Delete template id (space admins for a space template, server admins for a global one). Pages \
already made from it stay as they are. Idempotent in effect: a deleted template answers 404 not_found.",
    params(("id" = Uuid, Path)), responses((status = 204)))]
async fn template_delete(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    caller.write()?;
    let mut tx = db::begin(&state).await?;
    let row = visible(&mut tx, &caller, id, "FOR UPDATE OF t").await?;
    may_write(&caller, &row)?;
    sqlx::query("UPDATE omz.docs_templates SET deleted_at = now() WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    db::audit(
        &mut tx,
        &caller,
        "docs.template_deleted",
        &format!("template:{id}"),
        Map::new(),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/docs/templates/{id}/use", operation_id = "docs.template_use", tag = "docs",
    summary = "Make a page from a template",
    description = "Make a page from template id in space_key under parent_id (null = the top level), placed \
after_id or before_id, titled title (default the template's name). Same rules as docs.page_create with \
template_id: edit on the destination; a space template needs view on its own space, and admin there to use it in \
another space. Answers 201 with the new page (format none).",
    params(("id" = Uuid, Path)), request_body = UseTemplate, responses((status = 201, body = DocPage)))]
async fn template_use(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(b): Json<UseTemplate>,
) -> Result<(StatusCode, Json<DocPage>)> {
    caller.write()?;
    let name = match b.title.clone() {
        Some(t) => t,
        None => read(&state, &caller, id).await?.name,
    };
    let page = NewPage {
        space_key: b.space_key,
        parent_id: b.parent_id,
        after_id: b.after_id,
        before_id: b.before_id,
        title: Some(name),
        template_id: Some(id),
        ..NewPage::default()
    };
    let made = pages::create(&state, &caller, page).await.map_err(busy)?;
    Ok((StatusCode::CREATED, Json(made)))
}

#[derive(OpenApi)]
#[openapi(
    paths(
        templates_list,
        template_get,
        template_create,
        template_update,
        template_delete,
        template_use
    ),
    components(schemas(
        Template,
        NewTemplate,
        TemplatePatch,
        UseTemplate,
        TemplatePage,
        Widens
    ))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/templates",
            get(templates_list).post(template_create),
        )
        .route(
            "/api/v1/docs/templates/{id}",
            get(template_get)
                .patch(template_update)
                .delete(template_delete),
        )
        .route("/api/v1/docs/templates/{id}/use", post(template_use))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{body_doc, check_fields};

    fn failed_fields(result: omz_core::Result<()>) -> Vec<String> {
        match result {
            Err(omz_core::Error::Invalid { fields, .. }) => fields.into_keys().collect(),
            other => panic!("expected an invalid field, got {other:?}"),
        }
    }

    #[test]
    fn fields_and_bodies_are_checked() {
        assert!(
            check_fields(
                Some("x"),
                Some(&"d".repeat(2000)),
                Some("i"),
                Some("general")
            )
            .is_ok()
        );
        assert_eq!(
            failed_fields(check_fields(Some(" "), None, None, None)),
            ["name"]
        );
        assert_eq!(
            failed_fields(check_fields(Some(&"n".repeat(201)), None, None, None)),
            ["name"]
        );
        assert_eq!(
            failed_fields(check_fields(None, Some(&"d".repeat(2001)), None, None)),
            ["description"]
        );
        assert_eq!(
            failed_fields(check_fields(None, None, Some(&"i".repeat(65)), None)),
            ["icon"]
        );
        assert_eq!(
            failed_fields(check_fields(None, None, None, Some(&"c".repeat(65)))),
            ["category"]
        );
        assert!(body_doc(None, None).unwrap().is_none());
        assert!(body_doc(None, Some("# T".to_owned())).unwrap().is_some());
        assert!(
            body_doc(
                Some(json!({"type": "doc", "content": [{"type": "paragraph"}]})),
                None
            )
            .unwrap()
            .is_some()
        );
        assert!(body_doc(Some(json!({})), Some(String::new())).is_err());
    }
}
