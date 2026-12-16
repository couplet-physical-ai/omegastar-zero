use axum::body::Body;
use axum::extract::multipart::MultipartError;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::{CONTENT_DISPOSITION, CONTENT_TYPE, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use omz_core::page::{decode_cursor, encode_cursor};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};
use utoipa::OpenApi;
use uuid::Uuid;

use crate::markdown;
use crate::model::{
    AccessLevel, Attachment, AttachmentUploadForm, Comment, CommentResolve, CommentWrite,
    ContentInput, Format, GroupWrite, Items, MemberWrite, MovePage, Page, PageQuery, PageView,
    PageWrite, PersonRefSchema, RecentPage, Revision, SearchHit, SearchPage, SearchQuery, Space,
    SpaceAccess, SpaceAccessWrite, SpaceDetailsWrite, SpaceGroup, SpaceMember, SpaceWrite,
    Template, TemplatePatch, TemplateUse, TemplateWrite, Visibility,
};
use crate::notices;
use crate::store::{self, PageStatus};

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/spaces", get(spaces).post(space_create))
        .route("/api/v1/docs/spaces/{key}", patch(space_update))
        .route(
            "/api/v1/docs/spaces/{key}/access",
            get(space_access_get).put(space_access),
        )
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
        .route(
            "/api/v1/docs/templates/{id}",
            patch(template_patch).delete(template_delete),
        )
        .layer(DefaultBodyLimit::max(
            store::MAX_ATTACHMENT_BYTES.saturating_add(1024),
        ))
        .with_state(state)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        spaces, space_create, space_update, space_access, page_list, page_create, page_get, page_update, page_trash,
        page_move, revisions, revision_restore, comments, comment_create, comment_resolve,
        favorite_add, favorite_remove, attachment_upload, attachment_get, search, recent, favorites,
        trash_list, trash_restore, trash_purge, template_list, template_create, template_use,
        space_access_get, template_patch, template_delete
    ),
    components(schemas(
        Space, SpaceWrite, SpaceAccessWrite, SpaceDetailsWrite, Page, PageWrite, PageView, ContentInput, Format, MovePage,
        Revision, Comment, CommentWrite, CommentResolve, SearchHit, SearchPage, PersonRefSchema, RecentPage, Template,
        TemplateWrite, TemplateUse, Attachment, AttachmentUploadForm, AccessLevel, MemberWrite, GroupWrite,
        SpaceAccess, SpaceMember, SpaceGroup, TemplatePatch
    )),
    tags((name = "docs", description = "Spaces, pages, revisions, comments, and search"))
)]
pub(crate) struct ApiDoc;

#[utoipa::path(get, path = "/api/v1/docs/spaces", operation_id = "docs.spaces_list", tag = "docs", summary = "List spaces visible to the caller", responses((status = 200, body = Items<Space>)))]
async fn spaces(State(state): State<AppState>, actor: Actor) -> Result<Json<Items<Space>>> {
    store::require_read(&actor)?;
    let rows = sqlx::query_as::<_, Space>(
        "SELECT s.id, s.key, s.name, s.description, s.icon, s.visibility, s.created_by, s.created_at, s.updated_at \
         FROM omz.docs_v1_spaces s WHERE s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2)) \
         ORDER BY s.name, s.key",
    )
    .bind(actor.person())
    .bind(store::role_keys(&actor))
    .bind(actor.can("admin") || actor.can("docs:admin"))
    .fetch_all(state.db()?.pool())
    .await?;
    Ok(Json(Items::all(rows)))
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
        "INSERT INTO omz.docs_v1_spaces (id, key, name, description, icon, visibility, created_by) \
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
    store::require_space_write(state.db()?.pool(), id, &actor).await?;
    let mut tx = state.db()?.pool().begin().await?;
    let space = sqlx::query_as::<_, Space>(
        "UPDATE omz.docs_v1_spaces SET name = $2, description = $3, icon = $4, updated_at = now() WHERE id = $1 \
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

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/access", operation_id = "docs.space_access_get", tag = "docs", summary = "Show who may open a space and whether each member or group may change it", params(("key" = String, Path)), responses((status = 200, body = SpaceAccess)))]
async fn space_access_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<SpaceAccess>> {
    store::require_read(&actor)?;
    let pool = state.db()?.pool();
    let id = store::space_by_key(pool, &key, &actor).await?;
    let visibility =
        sqlx::query_scalar::<_, String>("SELECT visibility FROM omz.docs_v1_spaces WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await?;
    let members = sqlx::query_as::<_, (Uuid, String)>("SELECT person_id, level FROM omz.docs_v1_space_members WHERE space_id = $1 ORDER BY person_id")
        .bind(id).fetch_all(pool).await?;
    let groups = sqlx::query_as::<_, (String, String)>(
        "SELECT group_key, level FROM omz.docs_v1_space_groups WHERE space_id = $1 ORDER BY group_key",
    )
    .bind(id)
    .fetch_all(pool)
    .await?;
    let mut people = store::people(pool, members.iter().map(|(person, _)| *person)).await?;
    Ok(Json(SpaceAccess {
        visibility: Visibility::parse(&visibility),
        members: members
            .into_iter()
            .map(|(person_id, level)| SpaceMember {
                person_id,
                level: AccessLevel::parse(&level),
                person: people.remove(&person_id),
            })
            .collect(),
        groups: groups
            .into_iter()
            .map(|(key, level)| SpaceGroup {
                key,
                level: AccessLevel::parse(&level),
            })
            .collect(),
    }))
}

#[utoipa::path(put, path = "/api/v1/docs/spaces/{key}/access", operation_id = "docs.space_access_update", tag = "docs", summary = "Set a space's visibility and member lists", params(("key" = String, Path)), request_body = SpaceAccessWrite, responses((status = 200, body = Space)))]
async fn space_access(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
    Json(input): Json<SpaceAccessWrite>,
) -> Result<Json<Space>> {
    let id = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    store::require_space_manager(state.db()?.pool(), id, &actor).await?;
    let mut tx = state.db()?.pool().begin().await?;
    sqlx::query("UPDATE omz.docs_v1_spaces SET visibility = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(input.visibility.as_str())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM omz.docs_v1_space_members WHERE space_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM omz.docs_v1_space_groups WHERE space_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    insert_space_access(&mut tx, id, &input.members, &input.groups).await?;
    audit_tx(&mut tx, &actor, "docs.space_access_update", &format!("space:{id}"), &json!({"visibility":input.visibility.as_str(),"members":input.members.len(),"groups":input.groups.len()})).await?;
    let space = sqlx::query_as::<_, Space>("SELECT id, key, name, description, icon, visibility, created_by, created_at, updated_at FROM omz.docs_v1_spaces WHERE id = $1")
        .bind(id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(space))
}

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/pages", operation_id = "docs.page_list", tag = "docs", summary = "List the ordered page tree of a space", params(("key" = String, Path)), responses((status = 200, body = Items<Page>)))]
async fn page_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Items<Page>>> {
    store::require_read(&actor)?;
    let space = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    let pages = sqlx::query_as::<_, Page>(
        "SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at \
         FROM omz.docs_v1_pages WHERE space_id = $1 AND deleted_at IS NULL ORDER BY parent_id NULLS FIRST, position, id",
    ).bind(space).fetch_all(state.db()?.pool()).await?;
    Ok(Json(Items::all(pages)))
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
    store::require_space_write(pool, space_id, &actor).await?;
    validate_parent(pool, space_id, input.parent_id).await?;
    let (format, input_content) = input.content.into_parts(input.format);
    let (content, text) = store::format_content(format, input_content)?;
    let position = match input.position {
        Some(position) => position,
        None => sqlx::query_scalar::<_, i64>("SELECT coalesce(max(position), 0) + 1024 FROM omz.docs_v1_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL")
            .bind(space_id).bind(input.parent_id).fetch_one(pool).await?,
    };
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    let page = sqlx::query_as::<_, Page>(
        "INSERT INTO omz.docs_v1_pages (id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by) \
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
    notices::page_saved(&state, person, &page, None).await;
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
    store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let page = page_by_id(pool, id).await?;
    let person = store::person_id(&actor)?;
    let mut tx = pool.begin().await?;
    sqlx::query("INSERT INTO omz.docs_v1_recent_views (page_id, person_id, viewed_at) VALUES ($1, $2, now()) ON CONFLICT (page_id, person_id) DO UPDATE SET viewed_at = now()")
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
    let last_editor = store::people(pool, [page.updated_by])
        .await?
        .remove(&page.updated_by);
    Ok(Json(PageView {
        page,
        format,
        markdown: markdown_text,
        last_editor,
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
    store::require_space_write(pool, space_id, &actor).await?;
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
    let position = input.position.unwrap_or(latest.position);
    if unchanged(
        &latest,
        input.title.trim(),
        input.parent_id,
        position,
        &content,
    ) {
        tx.rollback().await?;
        return Ok(Json(latest).into_response());
    }
    sqlx::query("INSERT INTO omz.docs_v1_revisions (page_id, version, title, content, author_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (page_id, version) DO NOTHING")
        .bind(id).bind(latest.version).bind(&latest.title).bind(&latest.content).bind(latest.updated_by).execute(&mut *tx).await?;
    let updated = sqlx::query_as::<_, Page>(
        "UPDATE omz.docs_v1_pages SET title = $2, parent_id = $3, position = $4, content = $5, plain_text = $6, \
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
    notices::page_saved(&state, person, &updated, Some(&latest.content)).await;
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
    store::require_space_write(pool, space_id, &actor).await?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM omz.docs_v1_pages WHERE id = $1 UNION ALL \
         SELECT p.id FROM omz.docs_v1_pages p JOIN subtree s ON p.parent_id = s.id) \
         UPDATE omz.docs_v1_pages SET deleted_at = now() WHERE id IN (SELECT id FROM subtree)",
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
    store::require_space_write(pool, space_id, &actor).await?;
    validate_parent_change(pool, id, space_id, input.parent_id).await?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "UPDATE omz.docs_v1_pages SET parent_id = $2, position = $3, updated_at = now() WHERE id = $1",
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

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/revisions", operation_id = "docs.revisions_list", tag = "docs", summary = "List a page's versions, the current one first and marked current", params(("id" = Uuid, Path)), responses((status = 200, body = Items<Revision>)))]
async fn revisions(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Items<Revision>>> {
    store::require_read(&actor)?;
    let pool = state.db()?.pool();
    store::page_space(pool, id, &actor, PageStatus::Current).await?;
    let page = page_by_id(pool, id).await?;
    let mut rows = vec![Revision {
        page_id: page.id,
        version: page.version,
        title: page.title,
        content: page.content,
        author_id: page.updated_by,
        created_at: page.updated_at,
        current: true,
        author: None,
    }];
    rows.extend(sqlx::query_as::<_, Revision>("SELECT page_id, version, title, content, author_id, created_at FROM omz.docs_v1_revisions WHERE page_id = $1 AND version < $2 ORDER BY version DESC")
        .bind(id).bind(page.version).fetch_all(pool).await?);
    let people = store::people(pool, rows.iter().map(|row| row.author_id)).await?;
    for row in &mut rows {
        row.author = people.get(&row.author_id).cloned();
    }
    Ok(Json(Items::all(rows)))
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
    let space_id = store::page_space(pool, id, &actor, PageStatus::Current).await?;
    store::require_space_write(pool, space_id, &actor).await?;
    let mut tx = pool.begin().await?;
    let current = page_for_update(&mut tx, id).await?;
    let revision = sqlx::query_as::<_, Revision>("SELECT page_id, version, title, content, author_id, created_at FROM omz.docs_v1_revisions WHERE page_id = $1 AND version = $2")
        .bind(id).bind(version).fetch_optional(&mut *tx).await?.ok_or(Error::NotFound { what: "revision" })?;
    sqlx::query("INSERT INTO omz.docs_v1_revisions (page_id, version, title, content, author_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING")
        .bind(id).bind(current.version).bind(&current.title).bind(&current.content).bind(current.updated_by).execute(&mut *tx).await?;
    let text = markdown::plain_text(&revision.content);
    let page = sqlx::query_as::<_, Page>(
        "UPDATE omz.docs_v1_pages SET title = $2, content = $3, plain_text = $4, updated_by = $5, \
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

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/comments", operation_id = "docs.comments_list", tag = "docs", summary = "List comments on a page", params(("id" = Uuid, Path)), responses((status = 200, body = Items<Comment>)))]
async fn comments(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<Items<Comment>>> {
    store::require_read(&actor)?;
    store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    let pool = state.db()?.pool();
    let mut rows = sqlx::query_as::<_, Comment>("SELECT id, page_id, anchor_text, body, author_id, resolved, created_at FROM omz.docs_v1_comments WHERE page_id = $1 ORDER BY created_at, id")
        .bind(id).fetch_all(pool).await?;
    let people = store::people(pool, rows.iter().map(|row| row.author_id)).await?;
    for row in &mut rows {
        row.author = people.get(&row.author_id).cloned();
    }
    Ok(Json(Items::all(rows)))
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
    let mut comment = sqlx::query_as::<_, Comment>(
        "INSERT INTO omz.docs_v1_comments (id, page_id, anchor_text, body, author_id) VALUES ($1, $2, $3, $4, $5) \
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
    notices::commented(&state, &comment).await;
    comment.author = store::people(state.db()?.pool(), [person])
        .await?
        .remove(&person);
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
        sqlx::query("UPDATE omz.docs_v1_comments SET resolved = $3 WHERE id = $1 AND page_id = $2")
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

#[utoipa::path(get, path = "/api/v1/docs/me/recent", operation_id = "docs.recent_list", tag = "docs", summary = "List recently viewed pages", responses((status = 200, body = Items<RecentPage>)))]
async fn recent(State(state): State<AppState>, actor: Actor) -> Result<Json<Items<RecentPage>>> {
    store::require_read(&actor)?;
    let person = store::person_id(&actor)?;
    let rows = sqlx::query_as::<_, RecentPage>(
        "SELECT p.id, s.key AS space_key, p.title, r.viewed_at FROM omz.docs_v1_recent_views r \
         JOIN omz.docs_v1_pages p ON p.id = r.page_id JOIN omz.docs_v1_spaces s ON s.id = p.space_id \
         WHERE r.person_id = $1 AND p.deleted_at IS NULL AND (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY r.viewed_at DESC LIMIT 100",
    ).bind(person).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(Items::all(rows)))
}

#[utoipa::path(get, path = "/api/v1/docs/me/favorites", operation_id = "docs.favorites_list", tag = "docs", summary = "List favorite pages", responses((status = 200, body = Items<RecentPage>)))]
async fn favorites(State(state): State<AppState>, actor: Actor) -> Result<Json<Items<RecentPage>>> {
    store::require_read(&actor)?;
    let person = store::person_id(&actor)?;
    let rows = sqlx::query_as::<_, RecentPage>(
        "SELECT p.id, s.key AS space_key, p.title, f.created_at AS viewed_at FROM omz.docs_v1_favorites f \
         JOIN omz.docs_v1_pages p ON p.id = f.page_id JOIN omz.docs_v1_spaces s ON s.id = p.space_id \
         WHERE f.person_id = $1 AND p.deleted_at IS NULL AND (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
         EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY f.created_at DESC LIMIT 100",
    ).bind(person).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(Items::all(rows)))
}

#[utoipa::path(get, path = "/api/v1/docs/search", operation_id = "docs.search", tag = "docs", summary = "Search visible pages by title and plain text, best match first", params(SearchQuery), responses((status = 200, body = SearchPage)))]
async fn search(
    State(state): State<AppState>,
    actor: Actor,
    Query(query): Query<SearchQuery>,
) -> Result<Json<SearchPage>> {
    store::require_read(&actor)?;
    let q = query.q.trim();
    if q.is_empty() {
        return Err(Error::BadRequest {
            code: "empty_query",
            message: "search query cannot be empty".to_owned(),
        });
    }
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let offset = query
        .cursor
        .as_deref()
        .map(decode_cursor::<i64>)
        .transpose()?
        .unwrap_or(0)
        .max(0);
    let mut rows = sqlx::query_as::<_, SearchHit>(
        "SELECT p.id, s.key AS space_key, p.parent_id, p.title, \
         ts_headline('simple', p.plain_text, websearch_to_tsquery('simple', $1), 'MaxWords=24, MinWords=8') AS excerpt, \
         ts_rank(p.search_vector, websearch_to_tsquery('simple', $1)) AS rank, p.version, p.updated_at \
         FROM omz.docs_v1_pages p JOIN omz.docs_v1_spaces s ON s.id = p.space_id \
         WHERE p.deleted_at IS NULL AND p.search_vector @@ websearch_to_tsquery('simple', $1) \
         AND ($2::text IS NULL OR s.key = $2) AND \
         (s.visibility = 'everyone' OR s.created_by = $3 OR $5 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $3) OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($4))) \
         ORDER BY rank DESC, p.updated_at DESC, p.id LIMIT $6 OFFSET $7",
    ).bind(q).bind(query.space.as_deref()).bind(actor.person()).bind(store::role_keys(&actor))
        .bind(actor.can("admin") || actor.can("docs:admin")).bind(limit + 1).bind(offset)
        .fetch_all(state.db()?.pool()).await?;
    let page_size = usize::try_from(limit).unwrap_or(usize::MAX);
    let next_cursor = if rows.len() > page_size {
        rows.truncate(page_size);
        Some(encode_cursor(&(offset + limit))?)
    } else {
        None
    };
    Ok(Json(SearchPage {
        items: rows,
        next_cursor,
    }))
}

#[utoipa::path(get, path = "/api/v1/docs/trash", operation_id = "docs.trash_list", tag = "docs", summary = "List trashed pages in visible spaces", responses((status = 200, body = Items<Page>)))]
async fn trash_list(State(state): State<AppState>, actor: Actor) -> Result<Json<Items<Page>>> {
    store::require_read(&actor)?;
    let rows = sqlx::query_as::<_, Page>(
        "SELECT p.id, p.space_id, p.parent_id, p.position, p.title, p.content, p.plain_text, p.created_by, p.updated_by, p.updated_at, p.version, p.deleted_at \
         FROM omz.docs_v1_pages p JOIN omz.docs_v1_spaces s ON s.id = p.space_id WHERE p.deleted_at IS NOT NULL AND \
         (s.visibility = 'everyone' OR s.created_by = $1 OR $3 OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_members m WHERE m.space_id = s.id AND m.person_id = $1) OR \
          EXISTS (SELECT 1 FROM omz.docs_v1_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($2))) \
         ORDER BY p.deleted_at DESC, p.id",
    ).bind(actor.person()).bind(store::role_keys(&actor)).bind(actor.can("admin") || actor.can("docs:admin"))
        .fetch_all(state.db()?.pool()).await?;
    Ok(Json(Items::all(rows)))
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
    store::require_space_write(pool, space_id, &actor).await?;
    let mut tx = pool.begin().await?;
    let changed = sqlx::query(
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM omz.docs_v1_pages WHERE id = $1 UNION ALL \
         SELECT p.id FROM omz.docs_v1_pages p JOIN subtree s ON p.parent_id = s.id) \
         UPDATE omz.docs_v1_pages SET deleted_at = NULL WHERE id IN (SELECT id FROM subtree)",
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
        sqlx::query("DELETE FROM omz.docs_v1_pages WHERE id = $1 AND deleted_at IS NOT NULL")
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

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/templates", operation_id = "docs.templates_list", tag = "docs", summary = "List templates in a visible space", params(("key" = String, Path)), responses((status = 200, body = Items<Template>)))]
async fn template_list(
    State(state): State<AppState>,
    actor: Actor,
    Path(key): Path<String>,
) -> Result<Json<Items<Template>>> {
    store::require_read(&actor)?;
    let space_id = store::space_by_key(state.db()?.pool(), &key, &actor).await?;
    let rows = sqlx::query_as::<_, Template>("SELECT id, space_id, title, description, content, created_by, created_at FROM omz.docs_v1_templates WHERE space_id = $1 ORDER BY created_at, id")
        .bind(space_id).fetch_all(state.db()?.pool()).await?;
    Ok(Json(Items::all(rows)))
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
    store::require_space_write(pool, space_id, &actor).await?;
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
        "INSERT INTO omz.docs_v1_templates (id, space_id, title, description, content, created_by) VALUES ($1, $2, $3, $4, $5, $6) \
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
    let template = sqlx::query_as::<_, Template>("SELECT id, space_id, title, description, content, created_by, created_at FROM omz.docs_v1_templates WHERE id = $1")
        .bind(id).fetch_optional(pool).await?.ok_or(Error::NotFound { what: "template" })?;
    store::space_id(pool, template.space_id, &actor).await?;
    store::require_space_write(pool, template.space_id, &actor).await?;
    validate_parent(pool, template.space_id, input.parent_id).await?;
    let position = sqlx::query_scalar::<_, i64>("SELECT coalesce(max(position), 0) + 1024 FROM omz.docs_v1_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL")
        .bind(template.space_id).bind(input.parent_id).fetch_one(pool).await?;
    let page_id = Uuid::now_v7();
    let text = markdown::plain_text(&template.content);
    let mut tx = pool.begin().await?;
    let page = sqlx::query_as::<_, Page>(
        "INSERT INTO omz.docs_v1_pages (id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by) \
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
#[utoipa::path(patch, path = "/api/v1/docs/templates/{id}", operation_id = "docs.template_update", tag = "docs", summary = "Rename a template or change its description", params(("id" = Uuid, Path)), request_body = TemplatePatch, responses((status = 200, body = Template)))]
async fn template_patch(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<TemplatePatch>,
) -> Result<Json<Template>> {
    store::require_write(&actor)?;
    if let Some(title) = &input.title {
        store::validate_title(title)?;
    }
    let pool = state.db()?.pool();
    let space_id = template_space(pool, id, &actor).await?;
    store::require_space_write(pool, space_id, &actor).await?;
    let mut tx = pool.begin().await?;
    let template = sqlx::query_as::<_, Template>(
        "UPDATE omz.docs_v1_templates SET title = coalesce($2, title), description = coalesce($3, description) WHERE id = $1 \
         RETURNING id, space_id, title, description, content, created_by, created_at",
    )
    .bind(id)
    .bind(input.title.as_deref().map(str::trim))
    .bind(input.description.as_deref().map(str::trim))
    .fetch_one(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.template_update",
        &format!("template:{id}"),
        &json!({"title":template.title}),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(template))
}

#[utoipa::path(delete, path = "/api/v1/docs/templates/{id}", operation_id = "docs.template_delete", tag = "docs", summary = "Delete a template; pages made from it stay", params(("id" = Uuid, Path)), responses((status = 204)))]
async fn template_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    store::require_write(&actor)?;
    let pool = state.db()?.pool();
    let space_id = template_space(pool, id, &actor).await?;
    store::require_space_write(pool, space_id, &actor).await?;
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM omz.docs_v1_templates WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    audit_tx(
        &mut tx,
        &actor,
        "docs.template_delete",
        &format!("template:{id}"),
        &json!({"space_id":space_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The space of a template the actor can see.
async fn template_space(pool: &PgPool, id: Uuid, actor: &Actor) -> Result<Uuid> {
    let space_id =
        sqlx::query_scalar::<_, Uuid>("SELECT space_id FROM omz.docs_v1_templates WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?
            .ok_or(Error::NotFound { what: "template" })?;
    if store::space_visible(pool, space_id, actor).await? {
        Ok(space_id)
    } else {
        Err(Error::NotFound { what: "template" })
    }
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
    let space_id = store::page_space(state.db()?.pool(), id, &actor, PageStatus::Current).await?;
    store::require_space_write(state.db()?.pool(), space_id, &actor).await?;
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
        "INSERT INTO omz.docs_v1_attachments (id, page_id, file_name, content_type, bytes, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6) \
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
        "SELECT a.page_id, a.file_name, a.content_type, a.bytes FROM omz.docs_v1_attachments a WHERE a.id = $1",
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
        sqlx::query("INSERT INTO omz.docs_v1_favorites (page_id, person_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(id).bind(person).execute(&mut *tx).await?;
    } else {
        sqlx::query("DELETE FROM omz.docs_v1_favorites WHERE page_id = $1 AND person_id = $2")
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
    members: &[MemberWrite],
    groups: &[GroupWrite],
) -> Result<()> {
    for member in members {
        let (person, level) = member.parts();
        sqlx::query("INSERT INTO omz.docs_v1_space_members (space_id, person_id, level) VALUES ($1, $2, $3) ON CONFLICT (space_id, person_id) DO UPDATE SET level = EXCLUDED.level")
            .bind(id).bind(person).bind(level.as_str()).execute(&mut **tx).await?;
    }
    for group in groups {
        let (key, level) = group.parts();
        let key = key.trim();
        if key.is_empty() || key.len() > 200 {
            return Err(Error::BadRequest {
                code: "invalid_group",
                message: "group keys must contain 1 to 200 characters".to_owned(),
            });
        }
        sqlx::query("INSERT INTO omz.docs_v1_space_groups (space_id, group_key, level) VALUES ($1, $2, $3) ON CONFLICT (space_id, group_key) DO UPDATE SET level = EXCLUDED.level")
            .bind(id).bind(key).bind(level.as_str()).execute(&mut **tx).await?;
    }
    Ok(())
}

async fn validate_parent(pool: &PgPool, space_id: Uuid, parent_id: Option<Uuid>) -> Result<()> {
    if let Some(parent_id) = parent_id {
        let valid = sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM omz.docs_v1_pages WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL)")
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
            "WITH RECURSIVE ancestors(id, parent_id) AS (SELECT id, parent_id FROM omz.docs_v1_pages WHERE id = $2 \
             UNION ALL SELECT p.id, p.parent_id FROM omz.docs_v1_pages p JOIN ancestors a ON p.id = a.parent_id) \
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
    sqlx::query_as::<_, Page>("SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at FROM omz.docs_v1_pages WHERE id = $1 AND deleted_at IS NULL")
        .bind(id).fetch_optional(pool).await?.ok_or(Error::NotFound { what: "page" })
}

/// A save that changes nothing (Edit, then Done without typing) keeps the page as it is: no new
/// version, revision or "updated by".
fn unchanged(
    latest: &Page,
    title: &str,
    parent_id: Option<Uuid>,
    position: i64,
    content: &Value,
) -> bool {
    latest.title == title
        && latest.parent_id == parent_id
        && latest.position == position
        && latest.content == *content
}

async fn page_for_update(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Result<Page> {
    sqlx::query_as::<_, Page>("SELECT id, space_id, parent_id, position, title, content, plain_text, created_by, updated_by, updated_at, version, deleted_at FROM omz.docs_v1_pages WHERE id = $1 AND deleted_at IS NULL FOR UPDATE")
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
    use super::validate_attachment_size;
    use axum::http::StatusCode;
    use omz_core::Error;

    #[test]
    fn attachment_size_rejects_oversize_inputs() {
        assert!(validate_attachment_size(20_971_520).is_ok());
        assert!(matches!(
            validate_attachment_size(20_971_521),
            Err(Error::Domain {
                status: StatusCode::PAYLOAD_TOO_LARGE,
                code: "attachment_too_large",
                ..
            })
        ));
    }
}
