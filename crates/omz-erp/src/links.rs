//! Links from ERP documents to tasks, chat topics and doc pages in Omegastar Zero.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use chrono::{DateTime, SecondsFormat, Utc};
use omz_core::{Actor, AppState, Error, audit};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use sqlx::postgres::PgRow;
use url::form_urlencoded::byte_serialize;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::api::{self, names};
use crate::docs::{Kind, Person};
use crate::keys::with_session;
use crate::model::{ErpError, ErpResult, Items};
use crate::{READ, WRITE};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/erp/{doctype}/{id}/links",
            get(links_list).post(links_create),
        )
        .route(
            "/api/v1/erp/{doctype}/{id}/links/{link}",
            delete(links_delete),
        )
}

#[derive(OpenApi)]
#[openapi(paths(links_list, links_create, links_delete))]
pub(crate) struct LinksApi;

/// A link from a document to a task, chat topic or doc page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct Link {
    pub(crate) id: Uuid,
    /// `task`, `chat` or `doc`.
    pub(crate) kind: String,
    /// A task id, a chat narrow such as `stream/procurement/topic/Calder`, or a page id.
    pub(crate) target: String,
    pub(crate) title: String,
    /// The app path that opens it.
    pub(crate) url: String,
    pub(crate) detail: Option<String>,
    pub(crate) created_by: Option<Person>,
    pub(crate) created_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct LinkWrite {
    /// `task`, `chat` or `doc`.
    kind: String,
    target: String,
    /// What the link shows; a doc page's own title when empty.
    #[serde(default)]
    title: Option<String>,
}

fn encode(segment: &str) -> String {
    byte_serialize(segment.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

/// The app path of a link target.
pub(crate) fn target_url(kind: &str, target: &str) -> String {
    match kind {
        "doc" => format!("/docs/pages/{}", encode(target)),
        "task" => format!("/tasks/{}", encode(target)),
        _chat => {
            let path: Vec<String> = target.split('/').map(encode).collect();
            format!("/chat/{}", path.join("/"))
        }
    }
}

fn detail(kind: &str) -> &'static str {
    match kind {
        "doc" => "Doc",
        "task" => "Task",
        _chat => "Chat",
    }
}

/// The checked kind and target, or field errors.
pub(crate) fn checked(body: &LinkWrite) -> ErpResult<(String, String)> {
    let kind = body.kind.trim();
    if !["task", "chat", "doc"].contains(&kind) {
        return Err(ErpError::field("kind", "use task, chat or doc"));
    }
    let target = body.target.trim().trim_matches('/');
    if target.is_empty() {
        return Err(ErpError::field("target", "is required"));
    }
    if kind == "doc" && Uuid::parse_str(target).is_err() {
        return Err(ErpError::field("target", "a doc page id"));
    }
    if kind == "task" && target.contains('/') {
        return Err(ErpError::field("target", "a task id"));
    }
    Ok((kind.to_owned(), target.to_owned()))
}

fn link(row: &PgRow) -> Result<Link, sqlx::Error> {
    let kind: String = row.try_get(1)?;
    let target: String = row.try_get(2)?;
    let title: Option<String> = row.try_get(3)?;
    let created_at: DateTime<Utc> = row.try_get(4)?;
    let email: Option<String> = row.try_get(5)?;
    let name: Option<String> = row.try_get(6)?;
    Ok(Link {
        id: row.try_get(0)?,
        url: target_url(&kind, &target),
        detail: Some(detail(&kind).to_owned()),
        title: title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| target.clone()),
        created_by: email.map(|email| Person {
            name: name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| email.clone()),
            email,
        }),
        created_at: created_at.to_rfc3339_opts(SecondsFormat::Secs, true),
        kind,
        target,
    })
}

/// The document must exist and the caller must see it in the books.
#[cfg_attr(test, mutants::skip)]
async fn visible(state: &AppState, actor: &Actor, kind: Kind, id: &str) -> ErpResult<()> {
    with_session(state, actor, |session| {
        let id = id.to_owned();
        async move {
            session.frappe.get(kind.doctype(), &id).await?;
            Ok(())
        }
    })
    .await
}

#[utoipa::path(get, path = "/api/v1/erp/{doctype}/{id}/links", operation_id = "erp.links_list", tag = "erp",
    summary = "List the tasks, chat topics and doc pages linked to a document",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id")),
    responses((status = 200, description = "The links, newest first", body = Items<Link>)))]
async fn links_list(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
) -> ErpResult<Json<Items<Link>>> {
    api::require(&actor, READ)?;
    let kind = api::kind(&doctype)?;
    visible(&state, &actor, kind, &id).await?;
    let rows = sqlx::query(
        "SELECT l.id, l.target_kind, l.target_id, l.title, l.created_at, p.email, p.name \
         FROM omz.erp_links l LEFT JOIN omz.people p ON p.id = l.created_by \
         WHERE l.doctype = $1 AND l.docname = $2 ORDER BY l.created_at DESC, l.id DESC",
    )
    .bind(kind.doctype())
    .bind(&id)
    .fetch_all(state.db()?.pool())
    .await?;
    let items = rows.iter().map(link).collect::<Result<Vec<_>, _>>()?;
    Ok(Json(Items {
        items,
        next_cursor: None,
    }))
}

/// A doc page's title, for links made without one.
#[cfg_attr(test, mutants::skip)]
async fn page_title(state: &AppState, page: &str) -> ErpResult<Option<String>> {
    let Ok(id) = Uuid::parse_str(page) else {
        return Ok(None);
    };
    let found = sqlx::query_scalar::<_, String>("SELECT title FROM omz.docs_pages WHERE id = $1")
        .bind(id)
        .fetch_optional(state.db()?.pool())
        .await;
    Ok(found.ok().flatten())
}

#[utoipa::path(post, path = "/api/v1/erp/{doctype}/{id}/links", operation_id = "erp.links_create", tag = "erp",
    summary = "Link a document to a task, chat topic or doc page",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id")),
    request_body = LinkWrite,
    responses((status = 200, description = "The link", body = Link), (status = 409, description = "already_exists: the document already links there")))]
async fn links_create(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id)): Path<(String, String)>,
    Json(body): Json<LinkWrite>,
) -> ErpResult<Json<Link>> {
    api::require(&actor, WRITE)?;
    let kind = api::kind(&doctype)?;
    let (target_kind, target) = checked(&body)?;
    visible(&state, &actor, kind, &id).await?;
    let mut title = body
        .title
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty());
    if title.is_none() && target_kind == "doc" {
        title = page_title(&state, &target).await?;
    }
    let mut tx = state.db()?.pool().begin().await?;
    let link_id = Uuid::now_v7();
    let made = sqlx::query(
        "INSERT INTO omz.erp_links (id, doctype, docname, target_kind, target_id, title, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (doctype, docname, target_kind, target_id) DO NOTHING",
    )
    .bind(link_id)
    .bind(kind.doctype())
    .bind(&id)
    .bind(&target_kind)
    .bind(&target)
    .bind(&title)
    .bind(actor.person())
    .execute(&mut *tx)
    .await?;
    if made.rows_affected() == 0 {
        return Err(ErpError::Core(Error::Conflict {
            code: "already_exists",
            message: format!("{} {id} already links to that {target_kind}", kind.label()),
        }));
    }
    audit::record(
        &mut *tx,
        &actor,
        "erp.link_created",
        &format!("erp:{}:{id}", kind.slug()),
        &json!({"link": link_id, "kind": target_kind, "target": target}),
    )
    .await?;
    let row = sqlx::query(
        "SELECT l.id, l.target_kind, l.target_id, l.title, l.created_at, p.email, p.name \
         FROM omz.erp_links l LEFT JOIN omz.people p ON p.id = l.created_by WHERE l.id = $1",
    )
    .bind(link_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut found = link(&row)?;
    if found.created_by.is_none()
        && let Actor::User { email, .. } = &actor
    {
        let known = names(&state, vec![email.clone()]).await?;
        found.created_by = Some(Person {
            name: known
                .get(&email.to_ascii_lowercase())
                .cloned()
                .unwrap_or_else(|| email.clone()),
            email: email.clone(),
        });
    }
    Ok(Json(found))
}

#[utoipa::path(delete, path = "/api/v1/erp/{doctype}/{id}/links/{link}", operation_id = "erp.links_delete", tag = "erp",
    summary = "Remove a link from a document",
    params(("doctype" = String, Path, description = "purchase_order, bill, invoice, payment, supplier, customer or item"), ("id" = String, Path, description = "The document's id"), ("link" = Uuid, Path, description = "The link's id")),
    responses((status = 204, description = "Removed"), (status = 404, description = "No such link on the document")))]
async fn links_delete(
    State(state): State<AppState>,
    actor: Actor,
    Path((doctype, id, link_id)): Path<(String, String, Uuid)>,
) -> ErpResult<StatusCode> {
    api::require(&actor, WRITE)?;
    let kind = api::kind(&doctype)?;
    let mut tx = state.db()?.pool().begin().await?;
    let gone =
        sqlx::query("DELETE FROM omz.erp_links WHERE id = $1 AND doctype = $2 AND docname = $3")
            .bind(link_id)
            .bind(kind.doctype())
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    if gone.rows_affected() == 0 {
        return Err(ErpError::Core(Error::NotFound { what: "link" }));
    }
    audit::record(
        &mut *tx,
        &actor,
        "erp.link_deleted",
        &format!("erp:{}:{id}", kind.slug()),
        &json!({"link": link_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::{LinkWrite, checked, target_url};
    use crate::model::ErpError;

    fn body(kind: &str, target: &str) -> LinkWrite {
        LinkWrite {
            kind: kind.to_owned(),
            target: target.to_owned(),
            title: None,
        }
    }

    fn refused(kind: &str, target: &str) -> String {
        let Err(ErpError::Invalid { fields, .. }) = checked(&body(kind, target)) else {
            panic!("accepted {kind} {target}");
        };
        fields.into_keys().collect()
    }

    #[test]
    fn targets_open_their_app_pages() {
        assert_eq!(
            target_url("doc", "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d"),
            "/docs/pages/0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d"
        );
        assert_eq!(target_url("task", "T 1"), "/tasks/T%201");
        assert_eq!(
            target_url("chat", "stream/procurement/topic/Calder supply"),
            "/chat/stream/procurement/topic/Calder%20supply"
        );
    }

    #[test]
    fn links_need_a_known_kind_and_a_fitting_target() {
        assert_eq!(
            checked(&body(" doc ", "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d"))
                .unwrap()
                .0,
            "doc"
        );
        assert_eq!(
            checked(&body("chat", "/stream/p/topic/C/")).unwrap().1,
            "stream/p/topic/C"
        );
        assert_eq!(checked(&body("task", "T-1")).unwrap().1, "T-1");
        assert_eq!(refused("email", "x"), "kind");
        assert_eq!(refused("chat", " / "), "target");
        assert_eq!(refused("doc", "not-a-page"), "target");
        assert_eq!(refused("task", "a/b"), "target");
    }
}
