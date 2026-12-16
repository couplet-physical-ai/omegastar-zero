//! `docs.page_copy`: a page, optionally with its visible subtree, copied to a destination. Copies get new ids,
//! start from the source's stored document and inherit the destination's access, unless that would let more
//! people read a copied page (`widen`). Every decision is taken under the tree locks of both spaces.

use std::collections::HashMap;
use std::result::Result as StdResult;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use omz_docmodel::Doc;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use sqlx::FromRow;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, Tx, acl};
use crate::error::{level_required, space_not_found};
use crate::events;
use crate::limits::{MAX_COPY, MAX_DEPTH, MAX_TITLE};
use crate::moves::lock::{begin_space, busy, fits_under};
use crate::moves::{Placement, placement_in, slot};
use crate::page_reads::{self, PageSummary};
use crate::pages::{Prepared, insert_row, lenient, prepare};
use crate::widen::{self, Audience, Readers};

/// A copy request.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsCopyIn)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "the request's independent switches"
)]
pub struct CopyIn {
    /// Destination space (default: the source's).
    pub space_key: Option<String>,
    /// Destination parent; null = the top level. Absent with no `space_key`: right after the source.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<Uuid>)]
    pub parent_id: Option<Option<Uuid>>,
    pub after_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    /// Default "Copy of <title>".
    pub title: Option<String>,
    /// Copy the pages under it that you can view (default false).
    #[serde(default)]
    pub include_children: bool,
    /// Default true.
    #[serde(default = "yes")]
    pub include_attachments: bool,
    /// Default true.
    #[serde(default = "yes")]
    pub include_labels: bool,
    /// Copy even though more people could read it than a copied page (needs admin on those pages).
    #[serde(default)]
    pub widen: bool,
    /// Run every check except widen and answer 200 {"widens"} without writing.
    #[serde(default)]
    pub dry_run: bool,
}

/// What a dry run found.
#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[schema(as = DocsWidens)]
pub struct Widens {
    /// The copy would let more people read a copied page than that page does.
    pub widens: bool,
}

/// A copy's answer: the new root (201), or a dry run's finding (200).
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum CopyOut {
    Written(Box<PageSummary>),
    Checked(Widens),
}

fn yes() -> bool {
    true
}

#[expect(
    clippy::option_option,
    reason = "absent and null mean different places"
)]
fn present<'de, D: Deserializer<'de>>(d: D) -> StdResult<Option<Option<Uuid>>, D::Error> {
    Option::<Uuid>::deserialize(d).map(Some)
}

fn too_large() -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_too_large",
        message: format!("a copy holds at most {MAX_COPY} pages"),
        hint: "Copy a smaller subtree, or copy without include_children and then copy its children one by one.",
    }
}

fn refused() -> Error {
    widen::refused(
        "docs_copy_widens",
        "copy",
        "An admin of the page can send widen: true to copy it anyway, or copy it somewhere as restricted.",
    )
}

fn moved() -> Error {
    Error::Conflict {
        code: "docs_page_moved",
        message: "the page moved to another space while it was being copied; copy it again"
            .to_owned(),
    }
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/copy", operation_id = "docs.page_copy", tag = "docs",
    summary = "Copy a page, optionally with its subtree",
    description = "Copy page id (view on it; edit on the destination) to space_key (default its own space) under \
parent_id (null = the top level; absent with no space_key = right after the source), placed after_id or before_id. \
title defaults to \"Copy of <title>\". include_children copies the pages under it that you can view (at most 500 \
pages, else 413 docs_too_large); include_attachments and include_labels default true. Copies get new ids and \
inherit the destination's access. When that would let more people read a copied page than the page itself, the \
copy is refused with 409 docs_copy_widens: send widen: true (admin on the source and every widening page) to copy \
anyway. dry_run: true runs every check except widen and answers 200 {\"widens\": bool} without writing. Answers \
201 with the new root's summary; 503 docs_tree_busy (retry).",
    params(("id" = Uuid, Path)), request_body = CopyIn,
    responses((status = 201, body = PageSummary), (status = 200, description = "dry_run", body = Widens)))]
async fn page_copy(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(b): Json<CopyIn>,
) -> Result<(StatusCode, Json<CopyOut>)> {
    caller.write()?;
    if b.title
        .as_deref()
        .is_some_and(|t| t.trim().chars().count() > MAX_TITLE)
    {
        return Err(Error::BadRequest {
            code: "docs_text_too_long",
            message: "title is at most 500 characters".to_owned(),
        });
    }
    let a = acl::page(&state, &caller, id).await?;
    let beside = b.parent_id.is_none() && b.space_key.is_none();
    let parent = if beside {
        page_reads::summary(&state, &caller, id).await?.parent_id
    } else {
        b.parent_id.flatten()
    };
    let key = b.space_key.clone().unwrap_or_else(|| a.space_key.clone());
    let after = match (beside, b.after_id, b.before_id) {
        (true, None, None) if parent == a.parent_id => Some(id),
        (_, after, _) => after,
    };
    let job = Job {
        source: id,
        source_space: a.space_id,
        key: &key,
        parent,
        neighbours: (after, b.before_id),
    };
    if let Some(root) = commit(&state, &caller, &job, &b).await.map_err(busy)? {
        events::publish_tree_of(&state, root, "created").await;
        let page = page_reads::summary(&state, &caller, root).await?;
        return Ok((StatusCode::CREATED, Json(CopyOut::Written(Box::new(page)))));
    }
    let widens = commit_dry(&state, &caller, &job, &b).await.map_err(busy)?;
    Ok((StatusCode::OK, Json(CopyOut::Checked(Widens { widens }))))
}

struct Job<'a> {
    source: Uuid,
    source_space: Uuid,
    key: &'a str,
    parent: Option<Uuid>,
    neighbours: (Option<Uuid>, Option<Uuid>),
}

#[derive(FromRow)]
struct SourceRow {
    id: Uuid,
    parent_id: Option<Uuid>,
    position: String,
    title: String,
    icon: Option<String>,
    width: String,
    content_json: Value,
    cover_blob_id: Option<Uuid>,
    cover_position: f32,
    depth: i32,
    acl_id: Uuid,
    acl_level: i16,
}

struct Checked {
    at: Placement,
    rows: Vec<SourceRow>,
    widens: bool,
}

async fn checked(
    tx: &mut Tx,
    c: &Caller,
    space: &acl::SpaceAccess,
    job: &Job<'_>,
    b: &CopyIn,
) -> Result<Checked> {
    let src = acl::page_in(tx, c, job.source).await?;
    if src.space_id != job.source_space {
        return Err(moved());
    }
    let at = placement_in(tx, c, space, job.parent).await?;
    let rows = sources(tx, c, job.source, src.sees_all, b.include_children).await?;
    if rows.len() > MAX_COPY {
        return Err(too_large());
    }
    fits_under(
        tx,
        at.parent_id,
        rows.iter().map(|r| r.depth).max().unwrap_or(0),
    )
    .await?;
    let wide = widening(tx, &src, &at, &rows).await?;
    let root_admin = src.sees_all || src.level == Level::Admin;
    let admin = if root_admin
        && rows
            .iter()
            .all(|r| src.sees_all || r.acl_level >= 4 || !wide.contains(&r.acl_id))
    {
        Ok(())
    } else {
        Err(level_required(Level::Admin))
    };
    if !b.dry_run {
        widen::allow(admin, !wide.is_empty(), b.widen, refused())?;
    }
    Ok(Checked {
        at,
        rows,
        widens: !wide.is_empty(),
    })
}

async fn commit(state: &AppState, c: &Caller, job: &Job<'_>, b: &CopyIn) -> Result<Option<Uuid>> {
    if b.dry_run {
        return Ok(None);
    }
    let (mut tx, space) = begin_space(state, c, job.key, Some(job.source_space)).await?;
    let ch = checked(&mut tx, c, &space, job, b).await?;
    let position = slot(&mut tx, c, &ch.at, job.neighbours, None).await?;
    let root = write(&mut tx, c, &ch, &position, b).await?;
    tx.commit().await?;
    Ok(Some(root))
}

async fn commit_dry(state: &AppState, c: &Caller, job: &Job<'_>, b: &CopyIn) -> Result<bool> {
    let (mut tx, space) = begin_space(state, c, job.key, Some(job.source_space)).await?;
    let ch = checked(&mut tx, c, &space, job, b).await?;
    slot(&mut tx, c, &ch.at, job.neighbours, None).await?;
    tx.rollback().await?;
    Ok(ch.widens)
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
async fn sources(
    tx: &mut Tx,
    c: &Caller,
    root: Uuid,
    sees_all: bool,
    children: bool,
) -> Result<Vec<SourceRow>> {
    Ok(sqlx::query_as(
        "WITH RECURSIVE down AS ( \
           SELECT $1::uuid AS id, 0 AS depth \
           UNION ALL \
           SELECT p.id, down.depth + 1 FROM omz.docs_pages p JOIN down ON p.parent_id = down.id \
           LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
           WHERE $4 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) AND down.depth < $6) \
         SELECT p.id, p.parent_id, p.position, p.title, p.icon, p.width, p.content_json, p.cover_blob_id, \
                p.cover_position, down.depth, p.acl_id, \
                coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = p.acl_id), 0)::int2 \
                  AS acl_level \
         FROM down JOIN omz.docs_pages p ON p.id = down.id \
         ORDER BY down.depth, p.position, p.id LIMIT $5",
    )
    .bind(root)
    .bind(c.keys())
    .bind(sees_all)
    .bind(children)
    .bind(i64::try_from(MAX_COPY).unwrap_or(i64::MAX).saturating_add(1))
    .bind(MAX_DEPTH)
    .fetch_all(&mut **tx)
    .await?)
}

async fn widening(
    tx: &mut Tx,
    src: &acl::PageAccess,
    at: &Placement,
    rows: &[SourceRow],
) -> Result<Vec<Uuid>> {
    let src_space = space_acl(tx, src.space_id).await?;
    let dst_space = space_acl(tx, at.space_id).await?;
    let mut acls: Vec<Uuid> = rows.iter().map(|r| r.acl_id).collect();
    acls.sort_unstable();
    acls.dedup();
    let held: Vec<Uuid> = acls
        .iter()
        .copied()
        .chain([src_space, at.acl_id, dst_space])
        .collect();
    acl::hold_acls(tx, &held).await?;
    let from: Vec<Readers> = acls
        .into_iter()
        .map(|acl_id| Readers {
            acl_id,
            space_acl: src_space,
        })
        .collect();
    let to = Audience::Readers(Readers {
        acl_id: at.acl_id,
        space_acl: dst_space,
    });
    let wide = widen::widening(tx, &from, to).await?;
    Ok(wide.into_iter().map(|r| r.acl_id).collect())
}

async fn space_acl(tx: &mut Tx, id: Uuid) -> Result<Uuid> {
    widen::space_readers(tx, id)
        .await?
        .map(|r| r.space_acl)
        .ok_or_else(space_not_found)
}

/// The root's title: the given one, else "Copy of <title>" cut to 500 characters.
pub fn root_title(given: Option<&str>, source: &str) -> String {
    match given.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => t.to_owned(),
        None => format!("Copy of {}", source.trim())
            .chars()
            .take(MAX_TITLE)
            .collect::<String>()
            .trim_end()
            .to_owned(),
    }
}

/// `doc` pointing its `attachmentId`s at the copy's attachments.
fn remapped(doc: Doc, remap: &HashMap<String, String>) -> Doc {
    if remap.is_empty() {
        return doc;
    }
    let mut json = doc.to_json();
    attachment_ids(&mut json, remap);
    omz_docmodel::validate(json).unwrap_or(doc)
}

fn attachment_ids(v: &mut Value, map: &HashMap<String, String>) {
    match v {
        Value::Object(o) => {
            if let Some(Value::String(s)) = o.get_mut("attachmentId")
                && let Some(new) = map.get(s.as_str())
            {
                s.clone_from(new);
            }
            o.values_mut().for_each(|x| attachment_ids(x, map));
        }
        Value::Array(items) => items.iter_mut().for_each(|x| attachment_ids(x, map)),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

async fn write(
    tx: &mut Tx,
    c: &Caller,
    ch: &Checked,
    root_position: &str,
    b: &CopyIn,
) -> Result<Uuid> {
    let ids: HashMap<Uuid, Uuid> = ch.rows.iter().map(|r| (r.id, Uuid::now_v7())).collect();
    let attachments = if b.include_attachments {
        attachment_plan(tx, &ids).await?
    } else {
        Vec::new()
    };
    let remap: HashMap<String, String> = attachments
        .iter()
        .map(|x| (x.0.to_string(), x.1.to_string()))
        .collect();
    let mut root = None;
    for (i, r) in ch.rows.iter().enumerate() {
        let new = ids.get(&r.id).copied().unwrap_or_else(Uuid::now_v7);
        let (parent, position, title) = if i == 0 {
            root = Some((r.id, new));
            (
                ch.at.parent_id,
                root_position,
                root_title(b.title.as_deref(), &r.title),
            )
        } else {
            (
                r.parent_id.and_then(|p| ids.get(&p).copied()),
                r.position.as_str(),
                r.title.clone(),
            )
        };
        let doc = remapped(lenient(r.content_json.clone()), &remap);
        let at = Placement {
            parent_id: parent,
            ..ch.at.clone()
        };
        let p: Prepared = prepare(&doc)?;
        insert_row(
            tx,
            c,
            &at,
            (new, &title, r.icon.as_deref(), &r.width, position),
            &p,
        )
        .await?;
        if let Some(blob) = r.cover_blob_id.filter(|_| b.include_attachments) {
            sqlx::query(
                "UPDATE omz.docs_pages SET cover_blob_id = $2, cover_position = $3 WHERE id = $1",
            )
            .bind(new)
            .bind(blob)
            .bind(r.cover_position)
            .execute(&mut **tx)
            .await?;
        }
    }
    let n_attachments = copy_attachments(tx, c, &attachments).await?;
    let labels = if b.include_labels {
        copy_labels(tx, c, &ids).await?
    } else {
        0
    };
    let (from, root) = root.unwrap_or_default();
    let mut data = Map::new();
    data.insert("source_id".to_owned(), Value::String(from.to_string()));
    data.insert("pages".to_owned(), Value::from(ch.rows.len()));
    data.insert("attachments".to_owned(), Value::from(n_attachments));
    data.insert("labels".to_owned(), Value::from(labels));
    db::audit(tx, c, "docs.page_copied", &format!("page:{root}"), data).await?;
    Ok(root)
}

async fn attachment_plan(
    tx: &mut Tx,
    pages: &HashMap<Uuid, Uuid>,
) -> Result<Vec<(Uuid, Uuid, Uuid)>> {
    let from: Vec<Uuid> = pages.keys().copied().collect();
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, page_id FROM omz.docs_page_attachments WHERE page_id = ANY($1) AND deleted_at IS NULL ORDER BY id",
    )
    .bind(&from)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id, page)| pages.get(&page).map(|p| (id, Uuid::now_v7(), *p)))
        .collect())
}

async fn copy_attachments(tx: &mut Tx, c: &Caller, rows: &[(Uuid, Uuid, Uuid)]) -> Result<u64> {
    let from: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let new: Vec<Uuid> = rows.iter().map(|r| r.1).collect();
    let pages: Vec<Uuid> = rows.iter().map(|r| r.2).collect();
    let done = sqlx::query(
        "INSERT INTO omz.docs_page_attachments (id, page_id, blob_id, filename, mime, size_bytes, width, height, \
           created_by, api_key_id, via_agent) \
         SELECT m.new, m.page, a.blob_id, a.filename, a.mime, a.size_bytes, a.width, a.height, $4, $5, $6 \
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS m(old, new, page) \
         JOIN omz.docs_page_attachments a ON a.id = m.old \
         ON CONFLICT (page_id, blob_id) DO NOTHING",
    )
    .bind(&from)
    .bind(&new)
    .bind(&pages)
    .bind(c.person_id())
    .bind(c.api_key_id())
    .bind(c.via_agent())
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}

async fn copy_labels(tx: &mut Tx, c: &Caller, ids: &HashMap<Uuid, Uuid>) -> Result<u64> {
    let from: Vec<Uuid> = ids.keys().copied().collect();
    let new: Vec<Uuid> = from.iter().filter_map(|f| ids.get(f).copied()).collect();
    let done = sqlx::query(
        "INSERT INTO omz.docs_page_labels (page_id, label_id, added_by) \
         SELECT m.new, l.label_id, $3 FROM unnest($1::uuid[], $2::uuid[]) AS m(old, new) \
         JOIN omz.docs_page_labels l ON l.page_id = m.old ON CONFLICT DO NOTHING",
    )
    .bind(&from)
    .bind(&new)
    .bind(c.person_id())
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}

#[derive(OpenApi)]
#[openapi(paths(page_copy), components(schemas(CopyIn, Widens)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/copy", post(page_copy))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::json;

    use super::{CopyIn, remapped, root_title};
    use crate::pages::{Format, parse};

    #[test]
    fn the_root_title_defaults_to_copy_of() {
        assert_eq!(root_title(None, " Plan "), "Copy of Plan");
        assert_eq!(root_title(Some("  "), "Plan"), "Copy of Plan");
        assert_eq!(root_title(Some(" Mine "), "Plan"), "Mine");
        assert_eq!(root_title(None, &"x".repeat(600)).chars().count(), 500);
    }

    #[test]
    fn parent_id_null_differs_from_absent_and_flags_default() {
        let absent: CopyIn = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.parent_id, None);
        assert!(absent.include_attachments && absent.include_labels);
        assert!(!absent.include_children && !absent.widen && !absent.dry_run);
        let null: CopyIn = serde_json::from_value(json!({"parent_id": null})).unwrap();
        assert_eq!(null.parent_id, Some(None));
        assert!(serde_json::from_value::<CopyIn>(json!({"nope": 1})).is_err());
    }

    #[test]
    fn attachment_ids_move_to_the_copies() {
        let doc = parse(
            Format::Json,
            json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "x"}]}]}),
        )
        .unwrap();
        assert_eq!(remapped(doc.clone(), &HashMap::new()), doc);
        let mut v = json!({"a": [{"attachmentId": "old"}, {"attachmentId": "keep"}]});
        let map = HashMap::from([("old".to_owned(), "new".to_owned())]);
        super::attachment_ids(&mut v, &map);
        assert_eq!(
            v,
            json!({"a": [{"attachmentId": "new"}, {"attachmentId": "keep"}]})
        );
    }
}
