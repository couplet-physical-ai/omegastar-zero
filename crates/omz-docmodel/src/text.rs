// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Plain text (search, excerpts), the heading outline and the references a page holds, and the storable check.
use crate::model::{Doc, Heading, Node, Refs, SchemaError, SchemaErrorCode};
use crate::render::marker;
use crate::schema::schema;
use crate::validate::MAX_TABLE_CELLS;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

#[expect(
    clippy::as_conversions,
    reason = "TryFrom is not const; a usize always fits a u64"
)]
const CAP: u64 = MAX_TABLE_CELLS as u64;

/// Refuses a body PostgreSQL cannot store: `text` and `jsonb` reject U+0000. The server checks raw markdown and
/// HTML bodies with it before parsing (a `Doc` never holds U+0000: `validate` refuses it, readers remove it).
pub fn check_storable(s: &str) -> Result<(), SchemaError> {
    let Some(at) = s.find('\0') else {
        return Ok(());
    };
    let ch = s.get(..at).map_or(0, |before| before.chars().count());
    let msg = format!("U+0000 (NUL) at character {ch}, which cannot be stored: remove it");
    Err(SchemaError::new(SchemaErrorCode::InvalidCharacter, "", msg))
}

/// The `table_too_large` message (docs-app shows it verbatim; count, limit and id are in the error's fields).
pub(crate) const TABLE_TOO_LARGE: &str =
    "Tables can have up to 20,000 cells, so nothing was changed.";

/// Refuses `next` (a REST/MCP/import write) when a table in it holds more than `MAX_TABLE_CELLS` cells and more than
/// the largest table with its block id in `stored`. A stored table over the cap kept the same size or smaller passes.
pub fn check_tables(next: &Doc, stored: Option<&Doc>) -> Result<(), SchemaError> {
    grown_table(next.root(), stored.map(Doc::root)).map_or(Ok(()), |g| Err(g.error()))
}

/// A table a write makes too large: where it is and its id.
pub(crate) struct Grown {
    path: Vec<usize>,
    pub block_id: Option<String>,
}

impl Grown {
    fn error(&self) -> SchemaError {
        let mut e = SchemaError::new(
            SchemaErrorCode::TableTooLarge,
            &pointer(&self.path),
            TABLE_TOO_LARGE,
        );
        (e.limit, e.block_id) = (Some(MAX_TABLE_CELLS), self.block_id.clone());
        e
    }
}

fn pointer(path: &[usize]) -> String {
    path.iter().fold(String::new(), |mut out, i| {
        write!(out, "/content/{i}").unwrap_or_default();
        out
    })
}

/// The first table of `next` over the cap and larger than the largest table with its id in `stored` (none: 0).
pub(crate) fn grown_table(next: &Node, stored: Option<&Node>) -> Option<Grown> {
    let mut before: Option<HashMap<&str, u64>> = None;
    find_table(next, |t, path| {
        let cells = table_cells(t);
        if cells <= CAP {
            return None;
        }
        let largest = before.get_or_insert_with(|| stored.map_or_default(largest_by_id));
        let was = t
            .block_id()
            .and_then(|id| largest.get(id))
            .copied()
            .unwrap_or(0);
        (cells > was).then(|| Grown {
            path: path.to_vec(),
            block_id: t.block_id().map(String::from),
        })
    })
}

/// Block id → cells of the largest table carrying it.
fn largest_by_id(root: &Node) -> HashMap<&str, u64> {
    let mut out: HashMap<&str, u64> = HashMap::new();
    find_table(root, |t, _| {
        if let Some(id) = t.block_id() {
            let cells = table_cells(t);
            out.entry(id)
                .and_modify(|c| *c = (*c).max(cells))
                .or_insert(cells);
        }
        None::<()>
    });
    out
}

/// Block ids of the tables over `MAX_TABLE_CELLS` cells, in document order.
pub(crate) fn oversized_tables(root: &Node) -> Vec<String> {
    let mut out = Vec::new();
    find_table(root, |t, _| {
        if table_cells(t) > CAP {
            out.extend(t.block_id().map(String::from));
        }
        None::<()>
    });
    out
}

/// A table's cells as prosemirror-tables' `TableMap` counts them: height (rows) × width (the most columns any row
/// is covered by, rowspans cut at the last row). One pass over the cells into a difference array over the rows.
pub(crate) fn table_cells(table: &Node) -> u64 {
    let height = table.content.len();
    let mut diff = vec![0i64; height + 1];
    for (r, row) in table.content.iter().enumerate() {
        for cell in &row.content {
            let cols = span(cell, "colspan", 1000);
            let rows = usize::try_from(span(cell, "rowspan", 65_534)).unwrap_or(usize::MAX);
            let end = r.saturating_add(rows).min(height);
            if let Some(d) = diff.get_mut(r) {
                *d = d.saturating_add(cols);
            }
            if let Some(d) = diff.get_mut(end) {
                *d = d.saturating_sub(cols);
            }
        }
    }
    let mut run = 0i64;
    let width = diff.iter().map(|d| {
        run = run.saturating_add(*d);
        run
    });
    let width = u64::try_from(width.max().unwrap_or(0)).unwrap_or(0);
    u64::try_from(height)
        .unwrap_or(u64::MAX)
        .saturating_mul(width)
}

fn span(cell: &Node, key: &str, max: u64) -> i64 {
    cell.attrs
        .get(key)
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(1)
        .clamp(1, max)
        .try_into()
        .unwrap_or(i64::MAX)
}

/// The first `Some` of `f` over every table under `root` in document order, given its child-index path (a heap
/// stack: no recursion on input depth).
fn find_table<'a, T>(
    root: &'a Node,
    mut f: impl FnMut(&'a Node, &[usize]) -> Option<T>,
) -> Option<T> {
    let mut path: Vec<usize> = Vec::new();
    let mut stack: Vec<(&Node, usize, usize)> = Vec::new();
    stack.extend(
        root.content
            .iter()
            .enumerate()
            .rev()
            .map(|(i, c)| (c, 0, i)),
    );
    while let Some((n, depth, i)) = stack.pop() {
        path.truncate(depth);
        path.push(i);
        if n.kind == "table"
            && let Some(out) = f(n, &path)
        {
            return Some(out);
        }
        stack.extend(
            n.content
                .iter()
                .enumerate()
                .rev()
                .map(|(j, c)| (c, depth + 1, j)),
        );
    }
    None
}

/// Plain text: one line per textblock, inline atoms as readable words (`@Name`, dates, status text).
pub fn to_text(doc: &Doc) -> String {
    let mut out = String::new();
    write_text(doc.root(), &mut out);
    out.truncate(out.trim_end().len());
    out
}

fn write_text(node: &Node, out: &mut String) {
    if node.kind == marker::CUT {
        out.push_str(marker::TEXT_CUT);
        out.push('\n');
        return;
    }
    let textblock = schema()
        .node(&node.kind)
        .is_some_and(|(_, s)| s.inline_content(schema()) || s.code);
    if textblock {
        for c in &node.content {
            out.push_str(&inline_text(c));
        }
        out.push('\n');
        return;
    }
    if let Some(line) = atom_block_text(node) {
        out.push_str(&line);
        out.push('\n');
    }
    for c in &node.content {
        write_text(c, out);
    }
}

fn atom_block_text(node: &Node) -> Option<String> {
    let attr = |k: &str| node.attr_str(k).unwrap_or("").to_string();
    let line = match node.kind.as_str() {
        "image" => [attr("alt"), attr("caption")]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        "file" => attr("name"),
        "expand" => attr("title"),
        "linkCard" | "embed" => attr("url"),
        _ => String::new(),
    };
    (!line.is_empty()).then_some(line)
}

/// The text an inline node contributes.
pub(crate) fn inline_text(n: &Node) -> String {
    match n.kind.as_str() {
        "text" => n.text.clone().unwrap_or_default(),
        "hardBreak" => "\n".into(),
        _ => atom_text(n),
    }
}

fn atom_text(n: &Node) -> String {
    let attr = |k: &str| n.attr_str(k).unwrap_or("").to_string();
    match n.kind.as_str() {
        "mention" => format!("@{}", mention_name(n)),
        "date" => attr("date"),
        "status" => attr("text"),
        "emoji" => n
            .attr_str("char")
            .map_or_else(|| format!(":{}:", attr("name")), String::from),
        "math" => attr("latex"),
        "entityLink" => n
            .attr_str("label")
            .map_or_else(|| format!("{}:{}", attr("kind"), attr("id")), String::from),
        _ => String::new(),
    }
}

/// The label, else "someone" (a person id) or "unknown user"; never the address (`mention.email` is `stripOnWrite`,
/// and old content may still carry one).
fn mention_name(n: &Node) -> &str {
    let label = n.attr_str("label").filter(|l| !l.trim().is_empty());
    let none = if super::mentions::person_id(n).is_some() {
        "someone"
    } else {
        "unknown user"
    };
    label.unwrap_or(none)
}

/// Every heading in document order; `id` is the heading's blockId (anchor `#h-<blockId>`).
pub fn outline(doc: &Doc) -> Vec<Heading> {
    let mut out = Vec::new();
    collect_headings(doc.root(), &mut out);
    out
}

fn collect_headings(node: &Node, out: &mut Vec<Heading>) {
    if node.kind == "heading" {
        let level = node
            .attrs
            .get("level")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(1)
            .clamp(1, 6);
        let level = u8::try_from(level).unwrap_or(1);
        let text: String = node.content.iter().map(inline_text).collect();
        let id = node.block_id().map(String::from);
        out.push(Heading {
            level,
            text: text.trim().to_string(),
            id: id.clone(),
            block_id: id,
        });
        return;
    }
    for c in &node.content {
        collect_headings(c, out);
    }
}

/// Links, page ids, mentions, blob/attachment ids and entity links, deduplicated in document order.
pub fn refs(doc: &Doc) -> Refs {
    let mut c = Collector::default();
    c.node(doc.root());
    let [
        links,
        page_ids,
        mentions,
        blob_ids,
        attachment_ids,
        entities,
        mention_emails,
    ] = c.lists;
    Refs {
        links,
        page_ids,
        mentions,
        mention_emails,
        blob_ids,
        attachment_ids,
        entities,
    }
}

const LINKS: usize = 0;
const PAGE_IDS: usize = 1;
const MENTIONS: usize = 2;
const BLOB_IDS: usize = 3;
const ATTACHMENT_IDS: usize = 4;
const ENTITIES: usize = 5;
const MENTION_EMAILS: usize = 6;

/// The `Refs` lists in field order, each with the set of values already in it (deduplication stays linear).
#[derive(Default)]
struct Collector {
    lists: [Vec<String>; 7],
    seen: [HashSet<String>; 7],
}

flag! {
    /// What a file node is.
    enum FileKind { Image, Attachment }
}

impl Collector {
    /// Adds `v` once; empty values and import placeholders are not references.
    fn push(&mut self, list: usize, v: Option<&str>) {
        let Some(v) = v.filter(|v| !v.is_empty() && !super::confluence::is_placeholder(v)) else {
            return;
        };
        let (Some(out), Some(seen)) = (self.lists.get_mut(list), self.seen.get_mut(list)) else {
            return;
        };
        if seen.insert(v.to_string()) {
            out.push(v.to_string());
        }
    }

    fn node(&mut self, n: &Node) {
        for m in n.marks.iter().filter(|m| m.kind == "link") {
            self.push(
                LINKS,
                m.attrs.get("href").and_then(serde_json::Value::as_str),
            );
        }
        match n.kind.as_str() {
            "linkCard" | "embed" => self.push(LINKS, n.attr_str("url")),
            "image" => self.files(n, FileKind::Image),
            "file" => self.files(n, FileKind::Attachment),
            "pageLink" | "include" | "childPages" => self.push(PAGE_IDS, n.attr_str("pageId")),
            "mention" => self.mention(n),
            "entityLink" => {
                let key = n
                    .attr_str("kind")
                    .zip(n.attr_str("id"))
                    .map(|(k, i)| format!("{k}:{i}"));
                self.push(ENTITIES, key.as_deref());
            }
            _ => {}
        }
        n.content.iter().for_each(|c| self.node(c));
    }

    /// Its person id; the address only when it has none (an address beside an id is inert).
    fn mention(&mut self, n: &Node) {
        match super::mentions::person_id(n) {
            Some(id) => self.push(MENTIONS, Some(id)),
            None => self.push(MENTION_EMAILS, n.attr_str("email")),
        }
    }

    fn files(&mut self, n: &Node, image: FileKind) {
        self.push(BLOB_IDS, n.attr_str("blobId"));
        self.push(ATTACHMENT_IDS, n.attr_str("attachmentId"));
        if image == FileKind::Image {
            self.push(LINKS, n.attr_str("src"));
        }
    }
}
