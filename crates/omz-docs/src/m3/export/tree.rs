//! The subtree `.zip`: one `<slug>-<short id>/index.<ext>` per visible page, nested like the tree. A hidden page's
//! subtree is left out (not lifted).

use std::collections::HashMap;
use std::io::{Cursor, Write as _};

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde_json::Value;
use sqlx::FromRow;
use uuid::Uuid;
use zip::result::ZipError;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::render::{self, Page, Source};
use super::{Exported, MAX_PAGES, MAX_ZIP_BYTES, too_large};
use crate::caller::Caller;
use crate::error::page_not_found;
use crate::versions::visible_titles;

/// Recursive tree reads stop here; reaching it means a cycle or a tree deeper than moves allow.
const MAX_DEPTH: i32 = 100;
/// Pages read and rendered at a time.
const CHUNK: usize = 16;
const SHORT_ID: usize = 8;

type Zip = ZipWriter<Cursor<Vec<u8>>>;

/// The zip being written, each page's folder and how pages are written.
struct Out {
    writer: Zip,
    dirs: HashMap<Uuid, String>,
    kind: Page,
}

#[derive(Debug, FromRow)]
struct Node {
    id: Uuid,
    parent_id: Option<Uuid>,
    title: String,
    bad: bool,
}

#[derive(Debug, FromRow)]
struct Row {
    id: Uuid,
    title: String,
    width: String,
    content_json: Value,
    damage: Value,
}

const VISIBLE: &str = "JOIN omz.docs_spaces s ON s.id = p.space_id \
     LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
     LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
     WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $4) \
       AND ($3 OR m.level IS NOT NULL OR sl.level = 4)";

/// The `.zip` export of `root` (the caller can view it).
pub(super) async fn zip(
    state: &AppState,
    caller: &Caller,
    root: Uuid,
    kind: Page,
) -> Result<Exported> {
    let nodes = walk(state, caller, root).await?;
    let root_title = nodes
        .first()
        .map(|node| node.title.clone())
        .ok_or_else(page_not_found)?;
    let mut out = Out {
        writer: ZipWriter::new(Cursor::new(Vec::new())),
        dirs: dirs(&nodes),
        kind,
    };
    let mut cut = false;
    for chunk in nodes.chunks(CHUNK) {
        cut |= write_chunk(state, caller, &mut out, chunk).await?;
    }
    let bytes = out
        .writer
        .finish()
        .map_err(|error| zip_error(&error))?
        .into_inner();
    Ok(Exported {
        filename: format!("{}.zip", render::slug(&root_title)),
        content_type: "application/zip",
        bytes,
        cut,
    })
}

async fn walk(state: &AppState, caller: &Caller, root: Uuid) -> Result<Vec<Node>> {
    let rows: Vec<Node> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH RECURSIVE down AS ( \
           SELECT p.id, p.parent_id, p.position, p.title, 0 AS depth FROM omz.docs_pages p {VISIBLE} AND p.id = $1 \
           UNION ALL \
           SELECT p.id, p.parent_id, p.position, p.title, down.depth + 1 FROM omz.docs_pages p \
           JOIN down ON p.parent_id = down.id {VISIBLE} AND down.depth < $5 \
         ) CYCLE id SET is_cycle USING path \
         SELECT id, parent_id, title, (is_cycle OR depth >= $5) AS bad FROM down \
         ORDER BY (is_cycle OR depth >= $5) DESC, depth, position, id LIMIT $6"
    )))
    .bind(root)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(caller.person_id())
    .bind(MAX_DEPTH)
    .bind(i64::try_from(MAX_PAGES).unwrap_or(i64::MAX).saturating_add(1))
    .fetch_all(state.db()?.pool())
    .await?;
    if rows.first().is_some_and(|node| node.bad) {
        tracing::error!(%root, max = MAX_DEPTH, "docs: export walk reached the depth bound");
        return Err(Error::Domain {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "docs_tree_inconsistent",
            message: "this page sits in a tree deeper than the server allows".to_owned(),
            hint: "Ask an admin to move the page higher in the tree; the server logged the page id.",
        });
    }
    if rows.len() > MAX_PAGES {
        return Err(too_large(format!(
            "an export holds at most {MAX_PAGES} pages; this tree has more"
        )));
    }
    Ok(rows)
}

// Each page's folder: its parent's folder plus `<slug>-<last 8 hex of its id>` (rows come parents first).
fn dirs(nodes: &[Node]) -> HashMap<Uuid, String> {
    let mut out: HashMap<Uuid, String> = HashMap::with_capacity(nodes.len());
    for node in nodes {
        let simple = node.id.simple().to_string();
        let short: String = simple
            .chars()
            .skip(simple.len().saturating_sub(SHORT_ID))
            .collect();
        let own = format!("{}-{short}", render::slug(&node.title));
        let dir = match node.parent_id.and_then(|parent| out.get(&parent)) {
            Some(parent) => format!("{parent}/{own}"),
            None => own,
        };
        out.insert(node.id, dir);
    }
    out
}

// Renders one chunk into the zip; true when one of its pages was cut at the read budget.
async fn write_chunk(
    state: &AppState,
    caller: &Caller,
    out: &mut Out,
    chunk: &[Node],
) -> Result<bool> {
    let ids: Vec<Uuid> = chunk.iter().map(|node| node.id).collect();
    let mut conn = state.db()?.pool().acquire().await?;
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.id, p.title, p.width, p.content_json, p.damage FROM omz.docs_pages p {VISIBLE} AND p.id = ANY($1)"
    )))
    .bind(&ids)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(caller.person_id())
    .fetch_all(&mut *conn)
    .await?;
    let mut by_id: HashMap<Uuid, Row> = rows.into_iter().map(|row| (row.id, row)).collect();
    let mut cut = false;
    for id in &ids {
        let (Some(row), Some(dir)) = (by_id.remove(id), out.dirs.get(id)) else {
            continue;
        };
        let src = Source::new(row.id, row.title, &row.width, row.content_json, &row.damage);
        let titles = visible_titles(&mut conn, caller, &src.doc).await?;
        let text = render::page(out.kind, &src, titles);
        add(
            &mut out.writer,
            &format!("{dir}/index.{}", out.kind.ext()),
            text.as_bytes(),
        )?;
        cut |= src.cut;
    }
    Ok(cut)
}

fn add(writer: &mut Zip, name: &str, bytes: &[u8]) -> Result<()> {
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer
        .start_file(name, opts)
        .map_err(|error| zip_error(&error))?;
    writer
        .write_all(bytes)
        .map_err(|error| zip_error(&error.into()))?;
    let written = writer.get_ref().map_or(0, |cursor| cursor.get_ref().len());
    if written > MAX_ZIP_BYTES {
        return Err(too_large(format!(
            "the export is larger than {} MiB",
            MAX_ZIP_BYTES >> 20
        )));
    }
    Ok(())
}

fn zip_error(error: &ZipError) -> Error {
    Error::Domain {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        code: "docs_export_failed",
        message: format!("the export zip could not be written: {error}"),
        hint: "Retry; if it keeps failing, export a smaller part of the tree.",
    }
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Node, dirs};

    #[test]
    fn folders_nest_under_their_parents_with_a_short_id() {
        let root = Uuid::from_u128(0x1234_5678_9abc);
        let child = Uuid::from_u128(0xdead_beef);
        let stray = Uuid::from_u128(0xfeed);
        let node = |id, parent_id, title: &str| Node {
            id,
            parent_id,
            title: title.to_owned(),
            bad: false,
        };
        let found = dirs(&[
            node(root, None, "Root Page"),
            node(child, Some(root), "Child"),
            node(stray, Some(Uuid::nil()), "Stray"),
        ]);
        assert_eq!(found[&root], "root-page-56789abc");
        assert_eq!(found[&child], "root-page-56789abc/child-deadbeef");
        assert_eq!(found[&stray], "stray-0000feed");
    }
}
