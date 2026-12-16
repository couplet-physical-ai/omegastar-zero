//! Labels: label lists with visible counts, pages by label, and set, add or remove a page's labels. Counts and page
//! lists are filtered by access in SQL, so a label used only on pages the caller cannot view is never listed.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, FromRow, PgConnection};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, Tx, acl};
use crate::principals::like_escape;

#[cfg(test)]
mod pg_tests;
mod query;

pub use query::{LabelFilter, Paged};

/// Most labels one page carries.
pub const MAX_LABELS: usize = 100;
/// Longest label, in characters.
pub const MAX_LABEL_CHARS: usize = 64;
/// Visible pages counted per label in `GET /api/v1/docs/labels`; more reads as `count_capped`.
pub const COUNT_CAP: i64 = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct LabelCount {
    pub name: String,
    /// Pages carrying the label that you can view, at most 100
    pub count: i64,
    /// More than 100 such pages (show "100+")
    pub count_capped: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct LabelsIn {
    /// The page's new labels (replaces them); trimmed, lower-cased, `^[^\s,]{1,64}$`, at most 100
    pub labels: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct LabelIn {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct LabelsOut {
    /// The page's labels, sorted
    pub labels: Vec<String>,
}

/// A page in a list: where it lives and when its content last changed.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema, FromRow)]
pub struct PageRef {
    pub id: Uuid,
    pub title: String,
    pub icon: Option<String>,
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub status: String,
    pub edited_at: DateTime<Utc>,
}

/// One page of [`PageRef`]s.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PageRefs {
    pub items: Vec<PageRef>,
    pub next_cursor: Option<String>,
}

/// One page of [`LabelCount`]s.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct LabelCounts {
    pub items: Vec<LabelCount>,
    pub next_cursor: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    paths(labels_get, label_pages_get, labels_put, label_post, label_delete),
    components(schemas(
        LabelCount,
        LabelCounts,
        LabelsIn,
        LabelIn,
        LabelsOut,
        PageRef,
        PageRefs
    ))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/labels", get(labels_get))
        .route("/api/v1/docs/labels/{name}/pages", get(label_pages_get))
        .route(
            "/api/v1/docs/pages/{id}/labels",
            put(labels_put).post(label_post),
        )
        .route(
            "/api/v1/docs/pages/{id}/labels/{name}",
            delete(label_delete),
        )
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/labels", operation_id = "docs.labels_list", tag = "docs",
    summary = "List labels on pages you can view, with how many such pages carry each",
    description = "Labels in name order, each with the number of pages you can view that carry it (counted up to \
100; count_capped says there are more). A label used only on pages hidden from you is not listed. q filters by name \
prefix. Paged by name: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing. Errors: 400 for a \
bad cursor, 403 without docs:read.",
    params(Paged, LabelFilter),
    responses((status = 200, body = LabelCounts)))]
async fn labels_get(
    State(state): State<AppState>,
    caller: Caller,
    Query(paged): Query<Paged>,
    Query(filter): Query<LabelFilter>,
) -> Result<Json<LabelCounts>> {
    caller.read()?;
    labels(&state, &caller, &paged.into(), &filter)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/v1/docs/labels/{name}/pages", operation_id = "docs.label_pages", tag = "docs",
    summary = "List the pages you can view that carry a label, newest first",
    description = "Pages carrying the label (matched trimmed and lower-cased) that you can view, newest page first; \
each item is a page summary (id, title, icon, space_key, parent_id, status, edited_at). Trashed pages and pages in \
deleted spaces are left out. Paged: limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing. \
Errors: 400 for a bad cursor, 403 without docs:read.",
    params(("name" = String, Path, description = "Label"), Paged),
    responses((status = 200, body = PageRefs)))]
async fn label_pages_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(name): Path<String>,
    Query(paged): Query<Paged>,
) -> Result<Json<PageRefs>> {
    caller.read()?;
    label_pages(&state, &caller, &name, &paged.into())
        .await
        .map(Json)
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/labels", operation_id = "docs.page_labels_set", tag = "docs",
    summary = "Replace a page's labels",
    description = "Sets the page's labels to exactly the list sent (needs edit on the page). Labels are trimmed and \
lower-cased, 1 to 64 characters with no whitespace, comma or control character; duplicates collapse; at most 100 per \
page. Returns the page's labels, sorted. A change writes an audit row. Errors: 400 docs_label_invalid, 403 without \
docs:write or edit, 404 for a page you cannot view, 409 for an archived page.",
    params(("id" = Uuid, Path, description = "Page id")), request_body = LabelsIn,
    responses((status = 200, body = LabelsOut)))]
async fn labels_put(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(body): Json<LabelsIn>,
) -> Result<Json<LabelsOut>> {
    caller.write()?;
    let wanted = normalize_all(&body.labels)?;
    write(&state, &caller, id, Change::Replace(wanted))
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/labels", operation_id = "docs.page_labels_add", tag = "docs",
    summary = "Add one label to a page",
    description = "Adds one label to the page (needs edit on the page); adding a label the page already has changes \
nothing. The name is trimmed and lower-cased, 1 to 64 characters with no whitespace, comma or control character, and \
a page carries at most 100. Returns the page's labels, sorted. Errors: 400 docs_label_invalid, 403 without docs:write \
or edit, 404 for a page you cannot view, 409 for an archived page.",
    params(("id" = Uuid, Path, description = "Page id")), request_body = LabelIn,
    responses((status = 200, body = LabelsOut)))]
async fn label_post(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(body): Json<LabelIn>,
) -> Result<Json<LabelsOut>> {
    caller.write()?;
    let name = normalize(&body.name)?;
    write(&state, &caller, id, Change::Add(name))
        .await
        .map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/labels/{name}", operation_id = "docs.page_label_remove",
    tag = "docs", summary = "Remove one label from a page",
    description = "Removes one label from the page (needs edit on the page); removing a label the page does not \
carry changes nothing. The name is matched trimmed and lower-cased. Returns the page's labels, sorted. Errors: 400 \
docs_label_invalid, 403 without docs:write or edit, 404 for a page you cannot view, 409 for an archived page.",
    params(("id" = Uuid, Path, description = "Page id"), ("name" = String, Path, description = "Label")),
    responses((status = 200, body = LabelsOut)))]
async fn label_delete(
    State(state): State<AppState>,
    caller: Caller,
    Path((id, name)): Path<(Uuid, String)>,
) -> Result<Json<LabelsOut>> {
    caller.write()?;
    let name = normalize(&name)?;
    write(&state, &caller, id, Change::Remove(name))
        .await
        .map(Json)
}

/// Labels by name with visible counts capped at [`COUNT_CAP`]; a label with no visible page is left out.
pub async fn labels(
    state: &AppState,
    caller: &Caller,
    list: &ListQuery,
    filter: &LabelFilter,
) -> Result<LabelCounts> {
    let after = list.cursor_key::<String>()?.unwrap_or_default();
    let prefix = filter.q.as_deref().map_or_default(str::trim);
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT l.name, c.n FROM omz.docs_labels l CROSS JOIN LATERAL ( \
           SELECT count(*) AS n FROM (SELECT 1 FROM omz.docs_page_labels pl \
             JOIN omz.docs_pages p ON p.id = pl.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
             LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
             LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id \
             WHERE pl.label_id = l.id AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
               AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $3) \
             LIMIT $4) v) c \
         WHERE l.name > $5 AND l.name LIKE $6 || '%' AND c.n > 0 \
         ORDER BY l.name LIMIT $7",
    )
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(caller.person_id())
    .bind(COUNT_CAP + 1)
    .bind(after)
    .bind(like_escape(&prefix.to_lowercase()))
    .bind(list.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    let page = Page::from_rows(rows, list, |(name, _)| name.clone())?;
    Ok(LabelCounts {
        items: page
            .items
            .into_iter()
            .map(|(name, n)| LabelCount {
                name,
                count: n.min(COUNT_CAP),
                count_capped: n > COUNT_CAP,
            })
            .collect(),
        next_cursor: page.next_cursor,
    })
}

/// Visible pages carrying `name`, newest page first.
pub async fn label_pages(
    state: &AppState,
    caller: &Caller,
    name: &str,
    list: &ListQuery,
) -> Result<PageRefs> {
    let before = list.cursor_key::<Uuid>()?.unwrap_or(Uuid::max());
    let rows: Vec<PageRef> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {PAGE_REF} FROM omz.docs_labels l \
         JOIN omz.docs_page_labels pl ON pl.label_id = l.id \
         JOIN omz.docs_pages p ON p.id = pl.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
         {VISIBLE_JOINS} \
         WHERE l.name = $3 AND pl.page_id < $4 AND {VISIBLE} \
         ORDER BY pl.page_id DESC LIMIT $5"
    )))
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(name.trim().to_lowercase())
    .bind(before)
    .bind(list.fetch())
    .bind(caller.person_id())
    .fetch_all(state.db()?.pool())
    .await?;
    let page = Page::from_rows(rows, list, |row| row.id)?;
    Ok(PageRefs {
        items: page.items,
        next_cursor: page.next_cursor,
    })
}

/// The [`PageRef`] columns of `p` in space `s`.
pub(crate) const PAGE_REF: &str =
    "p.id, p.title, p.icon, s.key AS space_key, p.parent_id, p.status, p.edited_at";
/// Joins `m` (page level) and `sl` (space level) for caller keys `$1`.
pub(crate) const VISIBLE_JOINS: &str = "LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
     LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id";
/// `p` is live and the caller (keys `$1`, server admin `$2`, person `$6`) can view it.
pub(crate) const VISIBLE: &str = "p.deleted_at IS NULL AND s.deleted_at IS NULL \
     AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $6)";

#[derive(Debug)]
enum Change {
    Replace(Vec<String>),
    Add(String),
    Remove(String),
}

// One transaction, access decided with the page row held. Adding or removing nothing writes no audit row.
async fn write(state: &AppState, caller: &Caller, id: Uuid, change: Change) -> Result<LabelsOut> {
    let mut tx = db::begin(state).await?;
    let access = acl::page_for_update_in(&mut tx, caller, id).await?;
    access.require(Level::Edit)?;
    let (added, removed) = apply(&mut tx, caller, id, change).await?;
    let labels = current(&mut tx, id).await?;
    if labels.len() > MAX_LABELS {
        return Err(too_many());
    }
    if added + removed > 0 {
        let mut data = Map::new();
        data.insert("added".to_owned(), Value::from(added));
        data.insert("removed".to_owned(), Value::from(removed));
        db::audit(
            &mut tx,
            caller,
            "docs.page_labels_changed",
            &format!("page:{id}"),
            data,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(LabelsOut { labels })
}

async fn apply(tx: &mut Tx, caller: &Caller, page: Uuid, change: Change) -> Result<(u64, u64)> {
    match change {
        Change::Replace(names) => {
            let removed = unlink(tx, page, &names, Unlink::Others).await?;
            Ok((link(tx, caller, page, &names).await?, removed))
        }
        Change::Add(name) => Ok((link(tx, caller, page, &[name]).await?, 0)),
        Change::Remove(name) => Ok((0, unlink(tx, page, &[name], Unlink::Named).await?)),
    }
}

async fn link(
    conn: &mut PgConnection,
    caller: &Caller,
    page: Uuid,
    names: &[String],
) -> Result<u64> {
    sqlx::query("INSERT INTO omz.docs_labels (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING")
        .bind(names)
        .execute(&mut *conn)
        .await?;
    let done = sqlx::query(
        "INSERT INTO omz.docs_page_labels (page_id, label_id, added_by) \
         SELECT $1, l.id, $3 FROM omz.docs_labels l WHERE l.name = ANY($2) ON CONFLICT DO NOTHING",
    )
    .bind(page)
    .bind(names)
    .bind(caller.person_id())
    .execute(conn)
    .await?;
    Ok(done.rows_affected())
}

/// Deletes the page's labels named in `names`, or every label not named.
#[derive(Debug, Clone, Copy)]
enum Unlink {
    Named,
    Others,
}

async fn unlink(
    conn: &mut PgConnection,
    page: Uuid,
    names: &[String],
    which: Unlink,
) -> Result<u64> {
    let others = match which {
        Unlink::Named => false,
        Unlink::Others => true,
    };
    let done = sqlx::query(
        "DELETE FROM omz.docs_page_labels pl USING omz.docs_labels l \
         WHERE pl.label_id = l.id AND pl.page_id = $1 AND (l.name = ANY($2)) <> $3",
    )
    .bind(page)
    .bind(names)
    .bind(others)
    .execute(conn)
    .await?;
    Ok(done.rows_affected())
}

async fn current(conn: &mut PgConnection, page: Uuid) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT l.name FROM omz.docs_page_labels pl JOIN omz.docs_labels l ON l.id = pl.label_id \
         WHERE pl.page_id = $1 ORDER BY l.name",
    )
    .bind(page)
    .fetch_all(conn)
    .await?)
}

/// A label as stored: trimmed and lower-cased, 1 to 64 characters, no whitespace, comma or control character.
pub fn normalize(raw: &str) -> Result<String> {
    let name = raw.trim().to_lowercase();
    let len = name.chars().count();
    if len == 0 || len > MAX_LABEL_CHARS || name.chars().any(bad_char) {
        return Err(invalid());
    }
    Ok(name)
}

fn bad_char(ch: char) -> bool {
    ch.is_whitespace() || ch.is_control() || ch == ','
}

/// Every label normalized, sorted and deduplicated; more than [`MAX_LABELS`] is refused.
pub fn normalize_all(raw: &[String]) -> Result<Vec<String>> {
    let mut names = raw
        .iter()
        .map(|name| normalize(name))
        .collect::<Result<Vec<_>>>()?;
    names.sort();
    names.dedup();
    if names.len() > MAX_LABELS {
        return Err(too_many());
    }
    Ok(names)
}

fn invalid() -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_label_invalid",
        message: "labels are 1-64 characters with no whitespace, commas or control characters"
            .to_owned(),
        hint: "Use something like \"release-notes\".",
    }
}

fn too_many() -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_label_invalid",
        message: format!("a page carries at most {MAX_LABELS} labels"),
        hint: "Remove labels first (DELETE /api/v1/docs/pages/{id}/labels/{name}), or send fewer.",
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_LABELS, normalize, normalize_all};

    #[test]
    fn labels_are_trimmed_lowered_and_checked() {
        assert_eq!(normalize("  Release-Notes ").unwrap(), "release-notes");
        assert_eq!(normalize(&"é".repeat(64)).unwrap(), "é".repeat(64));
        for bad in ["", "  ", "a b", "a,b", "a\u{7}", &"a".repeat(65)] {
            assert_eq!(
                normalize(bad).unwrap_err().body().error.code,
                "docs_label_invalid",
                "{bad:?}"
            );
        }
    }

    #[test]
    fn lists_are_sorted_deduplicated_and_capped() {
        let raw = ["b", "A", "a", "c"].map(str::to_owned);
        assert_eq!(normalize_all(&raw).unwrap(), ["a", "b", "c"]);
        let many: Vec<String> = (0..=MAX_LABELS).map(|n| format!("l{n}")).collect();
        assert!(normalize_all(&many).is_err());
        assert_eq!(normalize_all(&many[1..]).unwrap().len(), MAX_LABELS);
        let dupes: Vec<String> = (0..=MAX_LABELS).map(|_| "same".to_owned()).collect();
        assert_eq!(normalize_all(&dupes).unwrap(), ["same"]);
    }
}
