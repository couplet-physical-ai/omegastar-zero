use axum::body::Body;
use axum::extract::multipart::MultipartError;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use utoipa::OpenApi;
use uuid::Uuid;

use crate::markdown;
use crate::model::{
    Attachment, AttachmentUploadForm, Comment, CommentResolve, CommentWrite, ContentInput, Format,
    MovePage, Page, PageQuery, PageView, PageWrite, RecentPage, Revision, SearchHit, SearchQuery,
    Space, SpaceAccessWrite, SpaceDetailsWrite, SpaceWrite, Template, TemplateUse, TemplateWrite,
};
use crate::store::{self, PageStatus};

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/spaces", get(spaces).post(space_create))
        .route("/api/v1/docs/spaces/{key}", patch(space_update))
        .route("/api/v1/docs/spaces/{key}/access", put(space_access))
        .route(
            "/api/v1/docs/spaces/{key}/pages",
            get(page_list).post(page_create),
        )
        .route(
            "/api/v1/docs/spaces/{key}/templates",
            get(template_list).post(template_create),
        )
        .route(
            "/api/v1/docs/pages/{id}",
            get(page_get).put(page_update).delete(page_trash),
        )
        .route("/api/v1/docs/pages/{id}/move", post(page_move))
        .route("/api/v1/docs/pages/{id}/revisions", get(revisions))
        .route(
            "/api/v1/docs/pages/{id}/revisions/{version}/restore",
            post(revision_restore),
        )
        .route(
            "/api/v1/docs/pages/{id}/comments",
            get(comments).post(comment_create),
        )
        .route(
            "/api/v1/docs/pages/{id}/comments/{comment_id}",
            put(comment_resolve),
        )
        .route(
            "/api/v1/docs/pages/{id}/favorite",
            put(favorite_add).delete(favorite_remove),
        )
        .route(
            "/api/v1/docs/pages/{id}/attachments",
            post(attachment_upload),
        )
        .route("/api/v1/docs/attachments/{id}", get(attachment_get))
        .route("/api/v1/docs/search", get(search))
        .route("/api/v1/docs/me/recent", get(recent))
        .route("/api/v1/docs/me/favorites", get(favorites))
        .route("/api/v1/docs/trash", get(trash_list))
        .route("/api/v1/docs/trash/{id}/restore", post(trash_restore))
        .route("/api/v1/docs/trash/{id}/purge", post(trash_purge))
        .route("/api/v1/docs/templates/{id}/pages", post(template_use))
        .layer(DefaultBodyLimit::max(attachment_body_limit()))
        .with_state(state)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        spaces, space_create, space_update, space_access, page_list, page_create, page_get, page_update, page_trash,
        page_move, revisions, revision_restore, comments, comment_create, comment_resolve,
        favorite_add, favorite_remove, attachment_upload, attachment_get, search, recent, favorites,
        trash_list, trash_restore, trash_purge, template_list, template_create, template_use
    ),
    components(schemas(
        Space, SpaceWrite, SpaceAccessWrite, SpaceDetailsWrite, Page, PageWrite, PageView, ContentInput, Format, MovePage,
        Revision, Comment, CommentWrite, CommentResolve, SearchHit, RecentPage, Template,
        TemplateWrite, TemplateUse, Attachment, AttachmentUploadForm
    )),
    tags((name = "docs", description = "Spaces, pages, revisions, comments, and search"))
)]
pub(crate) struct ApiDoc;

#[utoipa::path(get, path = "/api/v1/docs/spaces", operation_id = "docs.spaces_list", tag = "docs", summary = "List spaces visible to the caller", responses((status = 200, body = [Space])))]
async fn spaces(State(state): State<AppState>, actor: Actor) -> Result<Json<Vec<Space>>> {
    store::require_read(&actor)?;
    let rows = sqlx::query_as::<_, Space>(
        "SELECT s.id, s.key, s.name, s.description, s.icon, s.visibility, s.created_by, s.created_at, s.updated_at \
         FROM omz.docs_spaces s WHERE s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2)) \
         ORDER BY s.name, s.key",
    )
    .bind(actor.person())
    .bind(store::role_keys(&actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .fetch_all(state.db()?.pool())
    .await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api/v1/docs/spaces", operation_id = "docs.space_create", tag = "docs", summary = "Create a Docs space", request_body = SpaceWrite, responses((status = 201, body = Space)))]
async fn space_create(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<SpaceWrite>,
) -> Result<(StatusCode, Json<Space>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    validate_space(&input)?;
    let id = Uuid::now_v7();
    let mut tx = state.db()?.pool().begin().await?;
    let space = sqlx::query_as::<_, Space>(
        "INSERT INTO omz.docs_spaces (id, key, name, description, icon, visibility, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         RETURNING id, key, name, description, icon, visibility, created_by, created_at, updated_at",
    )
    .bind(id)
    .bind(input.key.trim())
    .bind(input.name.trim())
    .bind(input.description.trim())
    .bind(input.icon.as_deref())
    .bind(input.visibility.as_str())
    .bind(person)
    .fetch_one(&mut *tx)
    .await?;
    insert_space_access(&mut tx, id, &input.members, &input.groups).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.space_create",
        &format!("space:{id}"),
        &json!({"key":space.key}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(space)))
}

#[utoipa::path(patch, path = "/api/v1/docs/spaces/{key}", operation_id = "docs.space_update", tag = "docs", summary = "Update a space's name, description, or icon", params(("key" = String, Path)), request_body = SpaceDetailsWrite, responses((status = 200, body = Space)))]
async fn space_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Json(input): Json<SpaceDetailsWrite>,
) -> Result<Json<Space>> {
    store::require_write(&actor)?;
    validate_space_details(&input)?;
    let id = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    let mut tx = state.db()?.pool().begin().await?;
    let space = sqlx::query_as::<_, Space>(
        "UPDATE omz.docs_spaces SET name = $2, description = $3, icon = $4, updated_at = now() WHERE id = $1 \
         RETURNING id, key, name, description, icon, visibility, created_by, created_at, updated_at",
    )
    .bind(id)
    .bind(input.name.trim())
    .bind(input.description.trim())
    .bind(input.icon.as_deref())
    .fetch_one(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.space_update",
        &format!("space:{id}"),
        &json!({"name":space.name}),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(space))
}

#[utoipa::path(put, path = "/api/v1/docs/spaces/{key}/access", operation_id = "docs.space_access_update", tag = "docs", summary = "Set a space's visibility and member lists", params(("key" = String, Path)), request_body = SpaceAccessWrite, responses((status = 200, body = Space)))]
async fn space_access(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Json(input): Json<SpaceAccessWrite>,
) -> Result<Json<Space>> {
    store::require_admin(&actor)?;
    let id = sqlx::query_scalar::<_, Uuid>("SELECT id FROM omz.docs_spaces WHERE key = $1")
        .bind(&key)
        .fetch_optional(state.db()?.pool())
        .await?
        .ok_or(Error::NotFound { what: "space" })?;
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query("UPDATE omz.docs_spaces SET visibility = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(input.visibility.as_str())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM omz.docs_space_members WHERE space_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM omz.docs_space_groups WHERE space_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    insert_space_access(&mut tx, id, &input.members, &input.groups).await?;
    audit_tx(&mut tx, &actor, "docs.space_access_update", &format!("space:{id}"), &json!({"visibility":input.visibility.as_str(),"members":input.members.len(),"groups":input.groups.len()})).await?;
    let space = sqlx::query_as::<_, Space>("SELECT id, key, name, description, icon, visibility, created_by, created_at, updated_at FROM omz.docs_spaces WHERE id = $1")
        .bind(id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(space))
}

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/pages", operation_id = "docs.page_list", tag = "docs", summary = "List the ordered page tree of a space", params(("key" = String, Path)), responses((status = 200, body = [Page])))]
async fn page_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Vec<Page>>> {
    store::require_read(&actor)?;
    let space = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    let pages = sqlx::query_as::<_, Page>(
        "SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at \
         FROM omz.docs_pages WHERE space_id = $1 AND deleted_at IS NULL ORDER BY parent_id NULLS FIRST, position, id",
    ).bind(space).fetch_all(state.db()?.pool()).await?;
    Ok(Json(pages))
}

#[utoipa::path(post, path = "/api/v1/docs/spaces/{key}/pages", operation_id = "docs.page_create", tag = "docs", summary = "Create a page from ProseMirror JSON or Markdown", params(("key" = String, Path)), request_body = PageWrite, responses((status = 201, body = Page)))]
async fn page_create(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Json(input): Json<PageWrite>,
) -> Result<(StatusCode, Json<Page>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    store::validate_title(&input.title)?;
    let pool = state.db()?.pool();
    let space_id = store::space_by_key(pool, &key, &actor).await?;
    validate_parent(pool, space_id, input.parent_id).await?;
    let (format, input_content) = input.content.into_parts(input.format);
    let (content, text) = store::format_content(format, input_content)?;
    let position = match input.position {
        Some(position) => position,
        None => sqlx::query_scalar::<_, i64>("SELECT coalesce(max(position), 0) + 1024 FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL")
            .bind(space_id).bind(input.parent_id).fetch_one(pool).await?,
    };
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    let page = sqlx::query_as::<_, Page>(
        "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) \
         RETURNING id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at",
    ).bind(id).bind(space_id).bind(input.parent_id).bind(position).bind(input.title.trim()).bind(content).bind(text).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.page_create",
        &format!("page:{id}"),
        &json!({"space_id":space_id}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(page)))
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_get", tag = "docs", summary = "Get a page as JSON or Markdown", params(("id" = Uuid, Path), PageQuery), responses((status = 200, body = PageView)))]
async fn page_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Query(query): Query<PageQuery>,
) -> Result<Json<PageView>> {
    store::require_read(&actor)?;
    let pool = state.db()?.pool();
    let space_id = store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let page = page_by_id(pool, id).await?;
    store::space_id(pool, space_id, &actor).await?;
    let person = store::person_id(&actor)?;
    let mut tx = pool.begin().await?;
    sqlx::query("INSERT INTO omz.docs_recent_views (page_id, person_id, viewed_at) VALUES ($1, $2, now()) ON CONFLICT (page_id, person_id) DO UPDATE SET viewed_at = now()")
        .bind(id).bind(person).execute(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.page_view",
        &format!("page:{id}"),
        &Value::Null,
    )
    .await?;
    tx.commit().await?;
    let format = query.format.unwrap_or_default();
    let markdown_text = (format == Format::Markdown).then(|| markdown::to_markdown(&page.content));
    Ok(Json(PageView {
        page,
        format,
        markdown: markdown_text,
    }))
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_update", tag = "docs", summary = "Save a page with optimistic version checking", params(("id" = Uuid, Path)), request_body = PageWrite, responses((status = 200, body = Page), (status = 409, description = "Version mismatch; response includes latest page")))]
async fn page_update(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<PageWrite>,
) -> Result<Response> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    let pool = state.db()?.pool();
    let space_id = store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let version = input.version.ok_or_else(|| Error::BadRequest {
        code: "version_required",
        message: "version is required for a page save".to_owned(),
    })?;
    store::validate_title(&input.title)?;
    validate_parent_change(pool, id, space_id, input.parent_id).await?;
    let (format, input_content) = input.content.into_parts(input.format);
    let (content, text) = store::format_content(format, input_content)?;
    let mut tx = pool.begin().await?;
    let latest = page_for_update(&mut tx, id).await?;
    if latest.version != version {
        tx.rollback().await?;
        return Ok(version_conflict(&latest).into_response());
    }
    sqlx::query("INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (page_id, version) DO NOTHING")
        .bind(id).bind(latest.version).bind(&latest.title).bind(&latest.content).bind(latest.updated_by).execute(&mut *tx).await?;
    let position = input.position.unwrap_or(latest.position);
    let updated = sqlx::query_as::<_, Page>(
        "UPDATE omz.docs_pages SET title = $2, parent_id = $3, position = $4, content = $5, plain_text = $6, \
         updated_by = $7, updated_at = now(), version = version + 1 WHERE id = $1 \
         RETURNING id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at",
    ).bind(id).bind(input.title.trim()).bind(input.parent_id).bind(position).bind(content).bind(text).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.page_update",
        &format!("page:{id}"),
        &json!({"version":updated.version}),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(updated).into_response())
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_trash", tag = "docs", summary = "Move a page and its descendants to trash", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn page_trash(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    store::require_write(&actor)?;
    let pool = state.db()?.pool();
    let space_id = store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM omz.docs_pages WHERE id = $1 UNION ALL \
         SELECT p.id FROM omz.docs_pages p JOIN subtree s ON p.parent_id = s.id) \
         UPDATE omz.docs_pages SET deleted_at = now() WHERE id IN (SELECT id FROM subtree)",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.page_trash",
        &format!("page:{id}"),
        &json!({"space_id":space_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/move", operation_id = "docs.page_move", tag = "docs", summary = "Move or reorder a page", params(("id" = Uuid, Path)), request_body = MovePage, responses((status = 204)))]
async fn page_move(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<MovePage>,
) -> Result<StatusCode> {
    store::require_write(&actor)?;
    let pool = state.db()?.pool();
    let space_id = store::page_space(pool, id, &actor, PageStatus::Current).await?;
    validate_parent_change(pool, id, space_id, input.parent_id).await?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "UPDATE omz.docs_pages SET parent_id = $2, position = $3, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(input.parent_id)
    .bind(input.position)
    .execute(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.page_move",
        &format!("page:{id}"),
        &json!({"parent_id":input.parent_id,"position":input.position}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/revisions", operation_id = "docs.revisions_list", tag = "docs", summary = "List previous saved versions of a page", params(("id" = Uuid, Path)), responses((status = 200, body = [Revision])))]
async fn revisions(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Revision>>> {
    store::require_read(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    let rows = sqlx::query_as::<_, Revision>("SELECT page_id, version, title, content, author_id, created_at FROM omz.docs_revisions WHERE page_id = $1 ORDER BY version DESC")
        .bind(id).fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/revisions/{version}/restore", operation_id = "docs.revision_restore", tag = "docs", summary = "Restore a saved page revision", params(("id" = Uuid, Path), ("version" = i32, Path)), responses((status = 200, body = Page)))]
async fn revision_restore(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, version)): Path<(Uuid, i32)>,
) -> Result<Json<Page>> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    let pool = state.db()?.pool();
    store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let mut tx = pool.begin().await?;
    let current = page_for_update(&mut tx, id).await?;
    let revision = sqlx::query_as::<_, Revision>("SELECT page_id, version, title, content, author_id, created_at FROM omz.docs_revisions WHERE page_id = $1 AND version = $2")
        .bind(id).bind(version).fetch_optional(&mut *tx).await?.ok_or(Error::NotFound { what: "revision" })?;
    sqlx::query("INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING")
        .bind(id).bind(current.version).bind(&current.title).bind(&current.content).bind(current.updated_by).execute(&mut *tx).await?;
    let text = markdown::plain_text(&revision.content);
    let page = sqlx::query_as::<_, Page>(
        "UPDATE omz.docs_pages SET title = $2, content = $3, plain_text = $4, updated_by = $5, \
         updated_at = now(), version = version + 1 WHERE id = $1 \
         RETURNING id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at",
    ).bind(id).bind(&revision.title).bind(&revision.content).bind(text).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.revision_restore",
        &format!("page:{id}"),
        &json!({"restored_version":version,"version":page.version}),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(page))
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/comments", operation_id = "docs.comments_list", tag = "docs", summary = "List comments on a page", params(("id" = Uuid, Path)), responses((status = 200, body = [Comment])))]
async fn comments(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<Comment>>> {
    store::require_read(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    let rows = sqlx::query_as::<_, Comment>("SELECT id, page_id, anchor_text, body, author_id, resolved, created_at FROM omz.docs_comments WHERE page_id = $1 ORDER BY created_at, id")
        .bind(id).fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/comments", operation_id = "docs.comment_create", tag = "docs", summary = "Add a page comment", params(("id" = Uuid, Path)), request_body = CommentWrite, responses((status = 201, body = Comment)))]
async fn comment_create(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<CommentWrite>,
) -> Result<(StatusCode, Json<Comment>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    validate_comment(&input)?;
    let comment_id = Uuid::now_v7();
    let mut tx = state.db()?.pool().begin().await?;
    let comment = sqlx::query_as::<_, Comment>(
        "INSERT INTO omz.docs_comments (id, page_id, anchor_text, body, author_id) VALUES ($1, $2, $3, $4, $5) \
         RETURNING id, page_id, anchor_text, body, author_id, resolved, created_at",
    ).bind(comment_id).bind(id).bind(input.anchor_text.as_deref()).bind(input.body.trim()).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.comment_create",
        &format!("comment:{comment_id}"),
        &json!({"page_id":id}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(comment)))
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/comments/{comment_id}", operation_id = "docs.comment_resolve", tag = "docs", summary = "Resolve or reopen a page comment", params(("id" = Uuid, Path), ("comment_id" = Uuid, Path)), request_body = CommentResolve, responses((status = 204)))]
async fn comment_resolve(
    State(state): State<AppState>,
    actor: Actor,
    Path((id, comment_id)): Path<(Uuid, Uuid)>,
    Json(input): Json<CommentResolve>,
) -> Result<StatusCode> {
    store::require_write(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    let mut tx = state.db()?.pool().begin().await?;
    let changed =
        sqlx::query("UPDATE omz.docs_comments SET resolved = $3 WHERE id = $1 AND page_id = $2")
            .bind(comment_id)
            .bind(id)
            .bind(input.resolved)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    if changed == 0 {
        return Err(Error::NotFound { what: "comment" });
    }
    audit_tx(
        &mut tx,
        &actor,
        "docs.comment_resolve",
        &format!("comment:{comment_id}"),
        &json!({"resolved":input.resolved}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/favorite", operation_id = "docs.favorite_add", tag = "docs", summary = "Favorite a page", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn favorite_add(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    favorite_change(&state, &actor, id, FavoriteChange::Add).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/favorite", operation_id = "docs.favorite_remove", tag = "docs", summary = "Remove a page from favorites", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn favorite_remove(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    favorite_change(&state, &actor, id, FavoriteChange::Remove).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/docs/me/recent", operation_id = "docs.recent_list", tag = "docs", summary = "List recently viewed pages", responses((status = 200, body = [RecentPage])))]
async fn recent(State(state): State<AppState>, actor: Actor) -> Result<Json<Vec<RecentPage>>> {
    store::require_read(&actor)?;
    let person = store::person_id(&actor)?;
    let rows = sqlx::query_as::<_, RecentPage>(
        "SELECT p.id, s.key AS space_key, p.title, r.viewed_at FROM omz.docs_recent_views r \
         JOIN omz.docs_pages p ON p.id = r.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE r.person_id = $1 AND p.deleted_at IS NULL AND (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY r.viewed_at DESC LIMIT 100",
    ).bind(person).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(get, path = "/api/v1/docs/me/favorites", operation_id = "docs.favorites_list", tag = "docs", summary = "List favorite pages", responses((status = 200, body = [RecentPage])))]
async fn favorites(State(state): State<AppState>, actor: Actor) -> Result<Json<Vec<RecentPage>>> {
    store::require_read(&actor)?;
    let person = store::person_id(&actor)?;
    let rows = sqlx::query_as::<_, RecentPage>(
        "SELECT p.id, s.key AS space_key, p.title, f.created_at AS viewed_at FROM omz.docs_favorites f \
         JOIN omz.docs_pages p ON p.id = f.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE f.person_id = $1 AND p.deleted_at IS NULL AND (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY f.created_at DESC LIMIT 100",
    ).bind(person).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(get, path = "/api/v1/docs/search", operation_id = "docs.search", tag = "docs", summary = "Search visible pages by title and plain text", params(SearchQuery), responses((status = 200, body = [SearchHit])))]
async fn search(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<SearchHit>>> {
    store::require_read(&actor)?;
    let q = query.q.trim();
    if q.is_empty() {
        return Err(Error::BadRequest {
            code: "empty_query",
            message: "search query cannot be empty".to_owned(),
        });
    }
    let rows = sqlx::query_as::<_, SearchHit>(
        "SELECT p.id, s.key AS space_key, p.parent_id, p.title, \
         ts_headline('simple', p.plain_text, websearch_to_tsquery('simple', $1), 'MaxWords=24, MinWords=8') AS excerpt, \
         ts_rank(p.search_vector, websearch_to_tsquery('simple', $1)) AS rank, p.version, p.updated_at \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.deleted_at IS NULL AND p.search_vector @@ websearch_to_tsquery('simple', $1) \
         AND ($2::text IS NULL OR s.key = $2) AND \
         (s.visibility = 'everyone' OR s.created_by = $3 OR $5 OR \
          EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $3) OR \
          EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($4))) \
         ORDER BY rank DESC, p.updated_at DESC LIMIT $6",
    ).bind(q).bind(query.space.as_deref()).bind(actor.person()).bind(store::role_keys(&actor))
        .bind(actor.can("admin") || actor.can("docs:admin")).bind(query.limit.unwrap_or(20).clamp(1, 100))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(get, path = "/api/v1/docs/trash", operation_id = "docs.trash_list", tag = "docs", summary = "List trashed pages in visible spaces", responses((status = 200, body = [Page])))]
async fn trash_list(State(state): State<AppState>, actor: Actor) -> Result<Json<Vec<Page>>> {
    store::require_read(&actor)?;
    let rows = sqlx::query_as::<_, Page>(
        "SELECT p.id, p.space_id, p.parent_id, p.position, p.title, p.content, p.plain_text, p.created_by, p.updated_by, p.updated_at, p.version, p.deleted_at \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id WHERE p.deleted_at IS NOT NULL AND \
         (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
          EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
          EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY p.deleted_at DESC, p.id",
    ).bind(actor.person()).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api/v1/docs/trash/{id}/restore", operation_id = "docs.trash_restore", tag = "docs", summary = "Restore a trashed page subtree", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn trash_restore(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    store::require_write(&actor)?;
    let pool = state.db()?.pool();
    let space_id = store::page_space(pool, id, &actor, PageStatus::Trash).await?;
    let mut tx = pool.begin().await?;
    let changed = sqlx::query(
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM omz.docs_pages WHERE id = $1 UNION ALL \
         SELECT p.id FROM omz.docs_pages p JOIN subtree s ON p.parent_id = s.id) \
         UPDATE omz.docs_pages SET deleted_at = NULL WHERE id IN (SELECT id FROM subtree)",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed == 0 {
        return Err(Error::NotFound {
            what: "trashed page",
        });
    }
    audit_tx(
        &mut tx,
        &actor,
        "docs.trash_restore",
        &format!("page:{id}"),
        &json!({"space_id":space_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/docs/trash/{id}/purge", operation_id = "docs.trash_purge", tag = "docs", summary = "Permanently delete a trashed page subtree", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn trash_purge(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    store::require_admin(&actor)?;
    let pool = state.db()?.pool();
    store::page_space(pool, id, &actor, PageStatus::Trash).await?;
    let mut tx = pool.begin().await?;
    let changed =
        sqlx::query("DELETE FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NOT NULL")
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    if changed == 0 {
        return Err(Error::BadRequest {
            code: "page_not_trashed",
            message: "only trashed pages can be purged".to_owned(),
        });
    }
    audit_tx(
        &mut tx,
        &actor,
        "docs.trash_purge",
        &format!("page:{id}"),
        &Value::Null,
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/templates", operation_id = "docs.templates_list", tag = "docs", summary = "List templates in a visible space", params(("key" = String, Path)), responses((status = 200, body = [Template])))]
async fn template_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Vec<Template>>> {
    store::require_read(&actor)?;
    let space_id = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    let rows = sqlx::query_as::<_, Template>("SELECT id, space_id, title, description, content, created_by, created_at FROM omz.docs_templates WHERE space_id = $1 ORDER BY created_at, id")
        .bind(space_id).fetch_all(state.db()?.pool()).await?;
    Ok(Json(rows))
}

#[utoipa::path(post, path = "/api/v1/docs/spaces/{key}/templates", operation_id = "docs.template_create", tag = "docs", summary = "Create a space template from a page", params(("key" = String, Path)), request_body = TemplateWrite, responses((status = 201, body = Template)))]
async fn template_create(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Json(input): Json<TemplateWrite>,
) -> Result<(StatusCode, Json<Template>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    store::validate_title(&input.title)?;
    let pool = state.db()?.pool();
    let space_id = store::space_by_key(pool, &key, &actor).await?;
    store::page_space(pool, input.page_id, &actor, PageStatus::Current).await?;
    let page = page_by_id(pool, input.page_id).await?;
    if page.space_id != space_id {
        return Err(Error::BadRequest {
            code: "template_space_mismatch",
            message: "source page must belong to this space".to_owned(),
        });
    }
    let template_id = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    let template = sqlx::query_as::<_, Template>(
        "INSERT INTO omz.docs_templates (id, space_id, title, description, content, created_by) VALUES ($1, $2, $3, $4, $5, $6) \
         RETURNING id, space_id, title, description, content, created_by, created_at",
    ).bind(template_id).bind(space_id).bind(input.title.trim()).bind(input.description.trim()).bind(page.content).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.template_create",
        &format!("template:{template_id}"),
        &json!({"space_id":space_id,"source_page":input.page_id}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(template)))
}

#[utoipa::path(post, path = "/api/v1/docs/templates/{id}/pages", operation_id = "docs.template_use", tag = "docs", summary = "Create a page from a template", params(("id" = Uuid, Path)), request_body = TemplateUse, responses((status = 201, body = Page)))]
async fn template_use(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<TemplateUse>,
) -> Result<(StatusCode, Json<Page>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    store::validate_title(&input.title)?;
    let pool = state.db()?.pool();
    let template = sqlx::query_as::<_, Template>("SELECT id, space_id, title, description, content, created_by, created_at FROM omz.docs_templates WHERE id = $1")
        .bind(id).fetch_optional(pool).await?.ok_or(Error::NotFound { what: "template" })?;
    store::space_id(pool, template.space_id, &actor).await?;
    validate_parent(pool, template.space_id, input.parent_id).await?;
    let position = sqlx::query_scalar::<_, i64>("SELECT coalesce(max(position), 0) + 1024 FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL")
        .bind(template.space_id).bind(input.parent_id).fetch_one(pool).await?;
    let page_id = Uuid::now_v7();
    let text = markdown::plain_text(&template.content);
    let mut tx = pool.begin().await?;
    let page = sqlx::query_as::<_, Page>(
        "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) \
         RETURNING id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at",
    ).bind(page_id).bind(template.space_id).bind(input.parent_id).bind(position).bind(input.title.trim()).bind(template.content).bind(text).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.template_use",
        &format!("page:{page_id}"),
        &json!({"template_id":id}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(page)))
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/attachments", operation_id = "docs.attachment_upload", tag = "docs", summary = "Upload a page attachment up to 20 MiB", params(("id" = Uuid, Path)), request_body(content = AttachmentUploadForm, content_type = "multipart/form-data"), responses((status = 201, body = Attachment)))]
async fn attachment_upload(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<Attachment>)> {
    store::require_write(&actor)?;
    let person = store::person_id(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    let (uploaded_name, content_type, body) = read_attachment(&mut multipart).await?;
    validate_attachment_size(body.len())?;
    let file_name = safe_file_name(&uploaded_name)?;
    let attachment_id = Uuid::now_v7();
    let size = i32::try_from(body.len()).map_err(|source| Error::BadRequest {
        code: "invalid_attachment",
        message: format!("attachment size is invalid: {source}"),
    })?;
    let mut tx = state.db()?.pool().begin().await?;
    let attachment = sqlx::query_as::<_, Attachment>(
        "INSERT INTO omz.docs_attachments (id, page_id, file_name, content_type, bytes, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6) \
         RETURNING id, page_id, file_name, content_type, octet_length(bytes) AS size, uploaded_by, created_at",
    ).bind(attachment_id).bind(id).bind(&file_name).bind(&content_type).bind(&body).bind(person)
        .fetch_one(&mut *tx).await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.attachment_upload",
        &format!("attachment:{attachment_id}"),
        &json!({"page_id":id,"size":size,"content_type":content_type}),
    )
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(attachment)))
}

#[utoipa::path(get, path = "/api/v1/docs/attachments/{id}", operation_id = "docs.attachment_get", tag = "docs", summary = "Download an attachment with its content type", params(("id" = Uuid, Path)), responses((status = 200, description = "Attachment bytes")))]
async fn attachment_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    store::require_read(&actor)?;
    let row = sqlx::query_as::<_, (Uuid, String, String, Vec<u8>)>(
        "SELECT a.page_id, a.file_name, a.content_type, a.bytes FROM omz.docs_attachments a WHERE a.id = $1",
    ).bind(id).fetch_optional(state.db()?.pool()).await?.ok_or(Error::NotFound { what: "attachment" })?;
    store::page_space(state.db()?.pool(), row.0, &actor, PageStatus::Current).await?;
    let mut response = Response::new(Body::from(row.3));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_str(&row.2).map_err(|source| Error::BadRequest {
            code: "invalid_content_type",
            message: source.to_string(),
        })?,
    );
    response.headers_mut().insert(
        CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", row.1)).map_err(
            |source| Error::BadRequest {
                code: "invalid_file_name",
                message: source.to_string(),
            },
        )?,
    );
    Ok(response)
}

#[derive(Clone, Copy)]
enum FavoriteChange {
    Add,
    Remove,
}

async fn favorite_change(
    state: &AppState,
    actor: &Actor,
    id: Uuid,
    change: FavoriteChange,
) -> Result<()> {
    store::require_write(actor)?;
    let person = store::person_id(actor)?;
    store::page_space(state.db()?.pool(), id, actor, PageStatus::Current).await?;
    let mut tx = state.db()?.pool().begin().await?;
    if matches!(change, FavoriteChange::Add) {
        sqlx::query("INSERT INTO omz.docs_favorites (page_id, person_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(id).bind(person).execute(&mut *tx).await?;
    } else {
        sqlx::query("DELETE FROM omz.docs_favorites WHERE page_id = $1 AND person_id = $2")
            .bind(id)
            .bind(person)
            .execute(&mut *tx)
            .await?;
    }
    let (action, data) = if matches!(change, FavoriteChange::Add) {
        ("docs.favorite_add", json!({"page_id":id}))
    } else {
        ("docs.favorite_remove", json!({"page_id":id}))
    };
    audit_tx(&mut tx, actor, action, &format!("page:{id}"), &data).await?;
    tx.commit().await?;
    Ok(())
}

async fn insert_space_access(
    tx: &mut Transaction<'_, Postgres>,
    id: Uuid,
    members: &[Uuid],
    groups: &[String],
) -> Result<()> {
    for member in members {
        sqlx::query("INSERT INTO omz.docs_space_members (space_id, person_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(id).bind(member).execute(&mut **tx).await?;
    }
    for group in groups {
        let key = group.trim();
        if key.is_empty() || key.len() > 200 {
            return Err(Error::BadRequest {
                code: "invalid_group",
                message: "group keys must contain 1 to 200 characters".to_owned(),
            });
        }
        sqlx::query("INSERT INTO omz.docs_space_groups (space_id, group_key) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(id).bind(key).execute(&mut **tx).await?;
    }
    Ok(())
}

async fn validate_parent(pool: &PgPool, space_id: Uuid, parent_id: Option<Uuid>) -> Result<()> {
    if let Some(parent_id) = parent_id {
        let valid = sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM omz.docs_pages WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL)")
            .bind(parent_id).bind(space_id).fetch_one(pool).await?;
        if !valid {
            return Err(Error::BadRequest {
                code: "invalid_parent",
                message: "parent must be an active page in the same space".to_owned(),
            });
        }
    }
    Ok(())
}

async fn validate_parent_change(
    pool: &PgPool,
    page_id: Uuid,
    space_id: Uuid,
    parent_id: Option<Uuid>,
) -> Result<()> {
    validate_parent(pool, space_id, parent_id).await?;
    if let Some(parent_id) = parent_id {
        let cycle = sqlx::query_scalar::<_, bool>(
            "WITH RECURSIVE ancestors(id, parent_id) AS (SELECT id, parent_id FROM omz.docs_pages WHERE id = $2 \
             UNION ALL SELECT p.id, p.parent_id FROM omz.docs_pages p JOIN ancestors a ON p.id = a.parent_id) \
             SELECT EXISTS (SELECT 1 FROM ancestors WHERE id = $1)",
        )
        .bind(page_id)
        .bind(parent_id)
        .fetch_one(pool)
        .await?;
        if cycle {
            return Err(Error::BadRequest {
                code: "page_cycle",
                message: "a page cannot be moved under itself or its descendant".to_owned(),
            });
        }
    }
    Ok(())
}

async fn page_by_id(pool: &PgPool, id: Uuid) -> Result<Page> {
    sqlx::query_as::<_, Page>("SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL")
        .bind(id).fetch_optional(pool).await?.ok_or(Error::NotFound { what: "page" })
}

async fn page_for_update(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Result<Page> {
    sqlx::query_as::<_, Page>("SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL FOR UPDATE")
        .bind(id).fetch_optional(&mut **tx).await?.ok_or(Error::NotFound { what: "page" })
}

fn version_conflict(latest: &Page) -> Response {
    let body = json!({
        "error": {
            "code": "docs_version_conflict",
            "message": "page version does not match the latest saved version",
            "hint": "Read the latest page and retry with its version."
        },
        "latest": latest
    });
    (StatusCode::CONFLICT, Json(body)).into_response()
}

async fn audit_tx(
    tx: &mut Transaction<'_, Postgres>,
    actor: &Actor,
    action: &str,
    target: &str,
    data: &Value,
) -> Result<()> {
    audit::record(&mut **tx, actor, action, target, data).await?;
    Ok(())
}

fn validate_space_details(input: &SpaceDetailsWrite) -> Result<()> {
    if input.name.trim().is_empty()
        || input.name.chars().count() > 200
        || input.description.chars().count() > 4000
        || input
            .icon
            .as_ref()
            .is_some_and(|icon| icon.chars().count() > 100)
    {
        return Err(Error::BadRequest {
            code: "invalid_space",
            message: "space name, description, or icon is invalid".to_owned(),
        });
    }
    Ok(())
}

fn validate_space(input: &SpaceWrite) -> Result<()> {
    let key = input.key.trim();
    let valid_key = !key.is_empty()
        && key.len() <= 80
        && key
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if !valid_key
        || input.name.trim().is_empty()
        || input.name.chars().count() > 200
        || input.description.chars().count() > 4000
    {
        return Err(Error::BadRequest {
            code: "invalid_space",
            message: "space key, name, or description is invalid".to_owned(),
        });
    }
    Ok(())
}

fn validate_comment(input: &CommentWrite) -> Result<()> {
    if input.body.trim().is_empty()
        || input.body.chars().count() > 20000
        || input
            .anchor_text
            .as_ref()
            .is_some_and(|text| text.chars().count() > 2000)
    {
        return Err(Error::BadRequest {
            code: "invalid_comment",
            message:
                "comment body must contain 1 to 20,000 characters and anchor text at most 2,000"
                    .to_owned(),
        });
    }
    Ok(())
}

async fn read_attachment(multipart: &mut Multipart) -> Result<(String, String, Vec<u8>)> {
    let mut selected = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|source| invalid_multipart_source(&source))?
    {
        if field.name() != Some("file") {
            continue;
        }
        if selected.is_some() {
            return Err(invalid_multipart());
        }
        let filename = field.file_name().ok_or_else(invalid_multipart)?.to_owned();
        let content_type = field
            .content_type()
            .unwrap_or("application/octet-stream")
            .to_owned();
        let body = field
            .bytes()
            .await
            .map_err(|source| invalid_multipart_source(&source))?
            .to_vec();
        selected = Some((filename, content_type, body));
    }
    selected.ok_or_else(invalid_multipart)
}

fn invalid_multipart() -> Error {
    Error::BadRequest {
        code: "invalid_multipart",
        message: "expected one multipart file field named file".to_owned(),
    }
}

fn invalid_multipart_source(source: &MultipartError) -> Error {
    Error::BadRequest {
        code: "invalid_multipart",
        message: format!("multipart upload could not be read: {source}"),
    }
}

fn safe_file_name(file_name: &str) -> Result<String> {
    let clean = file_name.trim();
    let safe = !clean.is_empty()
        && clean.len() <= 200
        && clean
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' '));
    if safe {
        Ok(clean.to_owned())
    } else {
        Err(Error::BadRequest {
            code: "invalid_file_name",
            message:
                "file name may contain only letters, digits, spaces, dots, hyphens, and underscores"
                    .to_owned(),
        })
    }
}

fn attachment_body_limit() -> usize {
    store::MAX_ATTACHMENT_BYTES + 1024
}

fn validate_attachment_size(size: usize) -> Result<()> {
    if size > store::MAX_ATTACHMENT_BYTES {
        return Err(Error::Domain {
            status: StatusCode::PAYLOAD_TOO_LARGE,
            code: "attachment_too_large",
            message: "attachment exceeds the 20 MiB limit".to_owned(),
            hint: "Upload a smaller file.",
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        attachment_body_limit, safe_file_name, validate_attachment_size, validate_comment,
        validate_space, validate_space_details,
    };
    use crate::model::{CommentWrite, SpaceDetailsWrite, SpaceWrite, Visibility};
    use crate::store;
    use axum::http::StatusCode;
    use omz_core::Error;

    #[test]
    fn attachment_size_and_request_body_limits_match_the_contract() {
        assert_eq!(attachment_body_limit(), store::MAX_ATTACHMENT_BYTES + 1024);
        assert!(validate_attachment_size(store::MAX_ATTACHMENT_BYTES).is_ok());
        assert!(matches!(
            validate_attachment_size(store::MAX_ATTACHMENT_BYTES + 1),
            Err(Error::Domain {
                status: StatusCode::PAYLOAD_TOO_LARGE,
                code: "attachment_too_large",
                ..
            })
        ));
    }

    #[test]
    fn space_details_validation_enforces_each_boundary() {
        let maximum = SpaceDetailsWrite {
            name: "n".repeat(200),
            description: "d".repeat(4000),
            icon: Some("i".repeat(100)),
        };
        assert!(validate_space_details(&maximum).is_ok());
        let invalid = [
            SpaceDetailsWrite {
                name: " ".to_owned(),
                description: String::new(),
                icon: None,
            },
            SpaceDetailsWrite {
                name: "n".repeat(201),
                description: String::new(),
                icon: None,
            },
            SpaceDetailsWrite {
                name: "n".to_owned(),
                description: "d".repeat(4001),
                icon: None,
            },
            SpaceDetailsWrite {
                name: "n".to_owned(),
                description: String::new(),
                icon: Some("i".repeat(101)),
            },
        ];
        for input in invalid {
            assert!(validate_space_details(&input).is_err());
        }
    }

    #[test]
    fn space_validation_enforces_key_and_text_limits() {
        let maximum = SpaceWrite {
            key: "a".repeat(80),
            name: "n".repeat(200),
            description: "d".repeat(4000),
            icon: None,
            visibility: Visibility::Everyone,
            members: Vec::new(),
            groups: Vec::new(),
        };
        assert!(validate_space(&maximum).is_ok());
        let invalid = [
            (String::new(), "name".to_owned(), String::new()),
            ("UPPER".to_owned(), "name".to_owned(), String::new()),
            ("a".repeat(81), "name".to_owned(), String::new()),
            ("valid".to_owned(), " ".to_owned(), String::new()),
            ("valid".to_owned(), "n".repeat(201), String::new()),
            ("valid".to_owned(), "name".to_owned(), "d".repeat(4001)),
        ];
        for (key, name, description) in invalid {
            let input = SpaceWrite {
                key,
                name,
                description,
                icon: None,
                visibility: Visibility::Everyone,
                members: Vec::new(),
                groups: Vec::new(),
            };
            assert!(validate_space(&input).is_err());
        }
    }

    #[test]
    fn comment_validation_enforces_body_and_anchor_limits() {
        assert!(
            validate_comment(&CommentWrite {
                body: "b".repeat(20_000),
                anchor_text: Some("a".repeat(2000)),
            })
            .is_ok()
        );
        let invalid = [
            CommentWrite {
                body: " ".to_owned(),
                anchor_text: None,
            },
            CommentWrite {
                body: "b".repeat(20_001),
                anchor_text: None,
            },
            CommentWrite {
                body: "comment".to_owned(),
                anchor_text: Some("a".repeat(2001)),
            },
        ];
        for input in invalid {
            assert!(validate_comment(&input).is_err());
        }
    }

    #[test]
    fn attachment_filenames_allow_safe_names_and_reject_other_characters() {
        assert_eq!(safe_file_name(" readme.txt ").unwrap(), "readme.txt");
        assert!(safe_file_name(&"a".repeat(200)).is_ok());
        assert!(safe_file_name("").is_err());
        assert!(safe_file_name("../private.txt").is_err());
        assert!(safe_file_name(&"a".repeat(201)).is_err());
    }
}
