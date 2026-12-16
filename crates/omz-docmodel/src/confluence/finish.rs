// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! After the walk: node budget, repair with deterministic ids, placeholders renumbered in document order, and
//! the final block ids of refs, notes, anchors and excerpts.
use super::cx::Cx;
use super::flow::Spans;
use super::resolve::{format_ph, parse_ph, ph_kind, visit_ph};
use super::{Imported, NoteKind, RefKind, SourceAnchor, SourceRef};
use crate::model::Node;
use crate::repair;
use crate::repair::NewIds;
use std::collections::{HashMap, HashSet};
use std::iter;
use std::mem;
use std::ops::Range;

/// Nodes kept (validate refuses more than 250 000; repair may add a few wrappers).
const MAX_OUT: usize = 200_000;
/// Notes kept per page; a pathological page gets one more saying the rest were dropped.
const MAX_NOTES: usize = 5_000;

pub(super) fn finish(mut cx: Cx<'_>, mut blocks: Vec<(Node, usize)>, spans: &Spans) -> Imported {
    note_blocks(&mut cx, &mut blocks, spans);
    let mut root = Node::element(
        "doc",
        serde_json::Map::new(),
        blocks.into_iter().map(|(b, _)| b).collect(),
    );
    let mut budget = MAX_OUT;
    if prune(&mut root, &mut budget) {
        cx.invalid(
            "output.size",
            "the page has too many elements; the end was dropped",
        );
    }
    if strip_atom_marks(&mut root) {
        cx.note_once(
            NoteKind::Lossy,
            "atom.marks",
            "formatting on links to pages, mentions, dates, statuses or emoji was dropped",
        );
    }
    width_note(&mut cx);
    let mut doc = repair::repair_with(root, NewIds::Deterministic);
    let refs = renumber(&mut doc.0, &mem::take(&mut cx.refs));
    let ids = block_ids(doc.root());
    let mut notes = mem::take(&mut cx.notes);
    notes
        .iter_mut()
        .filter(|n| n.block_id.as_ref().is_some_and(|b| !ids.contains(b)))
        .for_each(|n| n.block_id = None);
    cap_notes(&mut notes);
    let anchors: Vec<SourceAnchor> = cx
        .anchors
        .drain(..)
        .filter(|a| ids.contains(&a.block_id))
        .collect();
    let excerpts = cx
        .excerpts
        .drain(..)
        .filter(|e| ids.contains(&e.block_id))
        .collect();
    let refs = same_page_anchors(refs, &anchors, &cx.ctx.content_id);
    Imported {
        doc,
        notes,
        refs,
        anchors,
        excerpts,
    }
}

/// Each note gets the top-level block made from the source element it came from.
fn note_blocks(cx: &mut Cx<'_>, blocks: &mut [(Node, usize)], spans: &Spans) {
    for (notes, items) in spans {
        let Some(k) = span_block(blocks, items) else {
            continue;
        };
        let Some((block, _)) = blocks.get_mut(k) else {
            continue;
        };
        let id = cx.ensure_id(block);
        for n in cx.notes.iter_mut().take(notes.end).skip(notes.start) {
            n.block_id = Some(id.clone());
        }
    }
}

/// The block holding the first item of `items`: the first block starting inside the span, else the run before.
fn span_block(blocks: &[(Node, usize)], items: &Range<usize>) -> Option<usize> {
    if items.is_empty() {
        return None;
    }
    let k = blocks.partition_point(|(_, at)| *at < items.start);
    if blocks.get(k).is_some_and(|(_, at)| *at < items.end) {
        return Some(k);
    }
    k.checked_sub(1)
}

/// Keeps the first `budget` nodes in document order; true when something was cut.
fn prune(node: &mut Node, budget: &mut usize) -> bool {
    let mut cut = false;
    let mut keep = 0;
    for c in &mut node.content {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        cut |= prune(c, budget);
        keep += 1;
    }
    if keep < node.content.len() {
        node.content.truncate(keep);
        cut = true;
    }
    cut
}

/// Inline atoms (`pageLink`, `mention`, `hardBreak`, …) lose their marks: the stored Yjs document keeps marks on
/// text only, so a mark sent on an atom never reads back. True when a visible atom lost one.
fn strip_atom_marks(node: &mut Node) -> bool {
    let mut lost = false;
    for c in &mut node.content {
        if !c.is_text() && !c.marks.is_empty() {
            lost |= c.kind != "hardBreak";
            c.marks.clear();
        }
        lost |= strip_atom_marks(c);
    }
    lost
}

fn width_note(cx: &mut Cx<'_>) {
    let detail = match cx.width {
        1 => "page width: wide",
        2 => "page width: full",
        _ => return,
    };
    cx.note_once(NoteKind::Lossy, "page.width", detail);
}

fn cap_notes(notes: &mut Vec<super::ImportNote>) {
    if notes.len() > MAX_NOTES {
        let dropped = notes.len() - MAX_NOTES;
        notes.truncate(MAX_NOTES);
        notes.push(super::ImportNote {
            kind: NoteKind::Invalid,
            name: "notes.truncated".into(),
            detail: format!("{dropped} more notes were dropped"),
            block_id: None,
        });
    }
}

/// Renumbers placeholders by first appearance in the final document; refs no longer in it are dropped.
fn renumber(root: &mut Node, refs: &[SourceRef]) -> Vec<SourceRef> {
    let mut map: HashMap<usize, usize> = HashMap::new();
    let mut order: Vec<(usize, Option<String>)> = Vec::new();
    for block in &mut root.content {
        let top = block.block_id().map(String::from);
        visit_ph(block, &mut |v: &mut String| {
            let Some((kind, old)) = parse_ph(v) else {
                return;
            };
            let new = *map.entry(old).or_insert_with(|| {
                order.push((old, top.clone()));
                order.len() - 1
            });
            *v = format_ph(kind, new);
        });
    }
    let mut out = Vec::with_capacity(order.len());
    for (new, (old, top)) in order.into_iter().enumerate() {
        let Some(mut r) = refs.get(old).cloned() else {
            continue;
        };
        r.placeholder = format_ph(ph_kind(&r.node), new);
        r.block_id = top;
        out.push(r);
    }
    out
}

fn block_ids(root: &Node) -> HashSet<String> {
    let mut ids = HashSet::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if let Some(id) = n.block_id() {
            ids.insert(id.to_string());
        }
        stack.extend(n.content.iter());
    }
    ids
}

/// Same-page anchor links name the anchor as recorded (`#Title-Heading`, `#Heading-text` → `Heading`).
fn same_page_anchors(
    mut refs: Vec<SourceRef>,
    anchors: &[SourceAnchor],
    content_id: &str,
) -> Vec<SourceRef> {
    let names: HashSet<&str> = anchors.iter().map(|a| a.name.as_str()).collect();
    let mut keys: HashMap<String, &str> = HashMap::new();
    for a in anchors {
        keys.entry(anchor_key(&a.name)).or_insert(&a.name);
    }
    for r in &mut refs {
        let RefKind::Page {
            content_id: Some(c),
            space_key: None,
            title: None,
            anchor: Some(a),
            ..
        } = &mut r.kind
        else {
            continue;
        };
        if c == content_id
            && !names.contains(a.as_str())
            && let Some(name) = match_anchor(a, &keys)
        {
            *a = name;
        }
    }
    refs
}

fn match_anchor(frag: &str, keys: &HashMap<String, &str>) -> Option<String> {
    if frag.len() > 512 {
        return None;
    }
    let candidates = iter::once(frag).chain(
        frag.match_indices('-')
            .filter_map(|(i, _)| frag.get(i + 1..)),
    );
    candidates
        .map(anchor_key)
        .find_map(|k| keys.get(&k))
        .map(|n| (*n).to_string())
}

fn anchor_key(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(char::to_lowercase)
        .collect()
}
