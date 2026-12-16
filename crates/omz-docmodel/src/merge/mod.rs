// nollm-ignore-file: verbatim Folio port, core 1aa006b
#![doc = include_str!("rules.md")]
mod canon;
mod edited;
mod index;
mod inline;
mod pair;
mod patch;
mod plan;

use crate::html::{HtmlOpts, to_html};
use crate::ids::IdFiller;
use crate::markdown::{MarkdownOpts, chunks, parse_raw, parse_spans};
use crate::model::{Doc, Node};
use crate::repair::repair_children_at;
use crate::schema::schema;
use index::Index;
use pair::Pairing;
use plan::Build;
use std::collections::HashSet;

/// `from_markdown`, keeping every block of `current` that the markdown leaves unchanged (see the module rules).
/// Use it for markdown write-backs of an existing page (PUT content, MCP page writes).
pub fn from_markdown_onto(current: &Doc, markdown: &str) -> Doc {
    let chunks = chunks(
        current,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    );
    let (new, spans) = parse_spans(markdown);
    let same = canon::same_source(
        current,
        &chunks,
        &new,
        spans.as_deref().unwrap_or_default(),
        markdown,
    );
    let read: Vec<Option<Node>> = chunks
        .iter()
        .zip(&same)
        .map(|(c, s)| s.is_none().then(|| parse_raw(c)))
        .collect();
    let blocks: Vec<Option<&Node>> = same
        .iter()
        .zip(&read)
        .map(|(s, r)| match s {
            Some(j) => new.content.get(*j),
            None => r.as_ref().and_then(canon::single),
        })
        .collect();
    merge(&Index::with_blocks(current.root(), &blocks), &new, current)
}

/// `from_html`, keeping every block of `current` that the HTML leaves unchanged (`data-block-id`), as
/// `from_markdown_onto` does for markdown. Use it for HTML write-backs of an existing page.
pub fn from_html_onto(current: &Doc, html: &str) -> Doc {
    let canon = super::html::parse_raw(&to_html(current, &HtmlOpts::default()));
    merge(
        &Index::new(current.root(), &canon),
        &super::html::parse_raw(html),
        current,
    )
}

/// `new` with each subtree the format did not change (equal to the matching subtree of `canon`, which is `old`
/// read back through the same format) replaced by the `old` original, by the module rules.
#[expect(
    clippy::needless_pass_by_value,
    reason = "public API: the caller hands over the new document"
)]
pub fn keep_unchanged(old: &Doc, canon: &Doc, new: Doc) -> Doc {
    merge(&Index::new(old.root(), canon.root()), new.root(), old)
}

/// Copied current blocks are valid as stored; only the others are repaired, then ids are filled page-wide: random,
/// unique on the page and never one `current` holds (a deleted block's id must not come back on another block).
fn merge(ix: &Index<'_>, new: &Node, current: &Doc) -> Doc {
    let pairing = Pairing::new(ix);
    let plan = plan::plan(&pairing, new);
    let mut content = Vec::new();
    for (block, kept) in Build::new(&pairing, plan).doc(new) {
        if kept {
            content.push(block);
        } else {
            content.extend(repair_children_at("doc", vec![block], 2));
        }
    }
    if content.is_empty() {
        content = repair_children_at("doc", content, 2);
    }
    let mut root = Node::element("doc", serde_json::Map::new(), content);
    let mut ids = IdFiller::default();
    ids.avoid = all_ids(current.root());
    ids.fill(schema(), &mut root);
    let out = super::markdown::fit(Doc(root));
    if same_but_ids(out.root(), current.root()) {
        current.clone()
    } else {
        out
    }
}

/// `a` equals `b` but for block ids: such a write is a no-op (rules.md), every stored id stays.
fn same_but_ids(a: &Node, b: &Node) -> bool {
    let mut stack = vec![(a, b)];
    while let Some((x, y)) = stack.pop() {
        let same = x.kind == y.kind
            && x.text == y.text
            && x.marks == y.marks
            && attrs_but_id(x) == attrs_but_id(y);
        if !same || x.content.len() != y.content.len() {
            return false;
        }
        stack.extend(x.content.iter().zip(&y.content));
    }
    true
}

/// Every block id in `root`, iteratively.
fn all_ids(root: &Node) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        out.extend(n.block_id().map(String::from));
        stack.extend(&n.content);
    }
    out
}

fn attrs_but_id(n: &Node) -> Vec<(&String, &serde_json::Value)> {
    n.attrs
        .iter()
        .filter(|(k, _)| k.as_str() != "blockId")
        .collect()
}
