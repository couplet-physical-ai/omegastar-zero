// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What a whole-page write left on the page that the written document does not hold, because the server cannot
//! read it (or delete it): the reply names it, so the writer knows the page holds more than it sent.
use super::places::Places;
use super::{Left, textlike};
use crate::ids::{IdFiller, is_block_id};
use crate::model::{Doc, Node};
use crate::schema::schema;
use crate::validate::{MAX_DEPTH, MAX_NODES};
use crate::yjs::budget::Budget;
use crate::yjs::damage::{UnknownElement, path_handle};
use crate::yjs::read::{Owners, Reader};
use crate::yjs::values::out_to_json;
use crate::yjs::write::{Pre, Reduced, Wrote, fix_of};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ReadTxn, Xml, XmlElementRef};

/// What `write_y_checked` wrote beyond the document: every block or element the page still holds that the document
/// does not contain, and every attr whose stored out-of-rule value the write replaced, both in document order.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Written {
    pub kept: Vec<Kept>,
    pub attrs_replaced: Vec<AttrReplaced>,
    /// Block ids the page read before the write that no element on the page carries after it, in document order:
    /// deleted with what is anchored on them (comment threads, mentions), so the reply can say so.
    pub deleted: Vec<String>,
}

/// A block whose stored value of `attr` was out of its rule (read as fixed, `Damage.attr_fixes`) and that the write
/// replaced with the read value (the block re-created, or that attr set).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AttrReplaced {
    pub id: String,
    pub attr: String,
}

/// One kept element: its block id (else its `Damage` handle, `<tag>@<path>`; an unknown one's stored id first).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Kept {
    pub id: String,
    pub why: KeptWhy,
}

/// Why an element stayed although the written document does not contain it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KeptWhy {
    /// A block the document dropped, retyped or moved that holds inline content the server cannot read.
    UnreadInline,
    /// A block the server cannot read (or past the page limits), or a dropped one holding blocks it cannot read.
    UnreadBlock,
    /// An element of a node type this version does not know.
    Unknown,
    /// A block nested deeper than the read goes, or holding more levels than the server deletes.
    TooDeep,
}

/// `Written` from the write itself: the elements the read before it left out (`left`: never touched) and the ones it
/// reduced, at any depth; the fixed blocks whose fix it changed; the read's ids neither `next` nor those hold.
pub(super) fn of_write<T: ReadTxn>(
    txn: &T,
    pre: &Pre,
    (left, wrote): (&[Left], Wrote),
    next: &Doc,
) -> Written {
    let mut places = Places::new(txn);
    let kept = kept(txn, &pre.owners, (left, &wrote.reduced), &mut places);
    let attrs_replaced = replaced(txn, &pre.owners, &wrote, &mut places);
    let deleted = deleted(read_ids(&pre.kids.read), next.root(), &kept);
    Written {
        kept,
        attrs_replaced,
        deleted,
    }
}

/// The left-out and reduced elements, in document order as they now stand (one inside a holder the read after the
/// write leaves out included: still on the page, so never deleted).
fn kept<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    (left, reduced): (&[Left], &[Reduced]),
    places: &mut Places<'_, T>,
) -> Vec<Kept> {
    let mut out: Vec<(Vec<usize>, Kept)> = Vec::with_capacity(left.len() + reduced.len());
    for (el, depth) in left {
        let path = places.path(el);
        let kept = left_out(txn, owners, (el, *depth), &path);
        out.push((path, kept));
    }
    for r in reduced {
        let path = places.path(&r.el);
        let why = reduced_why(Holds::from(r.holds), Shape::from(textlike(r.el.tag())));
        out.push((
            path.clone(),
            Kept {
                id: element_id(txn, owners, &r.el, &path),
                why,
            },
        ));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|(_, k)| k).collect()
}

/// The blocks whose first attr fix is no longer what the read before the write reported, read again one by one
/// (only those the write edited in their fix scope or re-created), in document order.
fn replaced<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    wrote: &Wrote,
    places: &mut Places<'_, T>,
) -> Vec<AttrReplaced> {
    let found = recreated(txn, wrote);
    let mut out: Vec<(Vec<usize>, AttrReplaced)> = Vec::new();
    for f in &wrote.fixed {
        let fresh = || {
            found
                .get(&f.id)
                .map(|el| (el.clone(), Budget::page(MAX_NODES - 1)))
        };
        let Some((el, inner)) =
            f.at.as_ref()
                .map(|(el, b, _)| (el.clone(), *b))
                .or_else(fresh)
        else {
            continue;
        };
        let path = places.path(&el);
        if fix_of(txn, owners, (&el, inner, path.len() + 1), &f.id).as_deref()
            != Some(f.why.as_str())
        {
            out.push((
                path,
                AttrReplaced {
                    id: f.id.clone(),
                    attr: attr_of(&f.why),
                },
            ));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|(_, a)| a).collect()
}

/// The attr a fix reason names ("attr `<name>` reset").
pub(super) fn attr_of(why: &str) -> String {
    why.split('`').nth(1).unwrap_or(why).to_string()
}

/// The inserted elements carrying the stored id of a deleted fixed block (re-created), by that id.
fn recreated<T: ReadTxn>(txn: &T, wrote: &Wrote) -> HashMap<String, XmlElementRef> {
    let wanted: HashSet<&str> = wrote
        .fixed
        .iter()
        .filter(|f| f.at.is_none())
        .map(|f| f.id.as_str())
        .collect();
    let mut out = HashMap::new();
    let mut stack = if wanted.is_empty() {
        Vec::new()
    } else {
        wrote.inserted.clone()
    };
    while let Some(el) = stack.pop() {
        let stored = el.get_attribute(txn, "blockId").and_then(out_to_json);
        if let Some(id) = stored
            .as_ref()
            .and_then(Value::as_str)
            .filter(|id| wanted.contains(id))
        {
            out.entry(id.to_string()).or_insert_with(|| el.clone());
        }
        stack.extend(el.children(txn).filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        }));
    }
    out
}

/// A child the read left out (unknown, unreadable, too deep, past the limits, or dropped by the fit), at `depth`.
pub(super) fn left_out<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    (el, depth): (&XmlElementRef, usize),
    path: &[usize],
) -> Kept {
    let tag = el.tag().to_string();
    if schema().node(&tag).is_none() {
        let stored = el.get_attribute(txn, "blockId").and_then(out_to_json);
        let stored = stored.and_then(|v| v.as_str().map(String::from));
        return Kept {
            id: UnknownElement::new(&tag, stored, path.to_vec(), None).handle,
            why: KeptWhy::Unknown,
        };
    }
    let deep = depth >= MAX_DEPTH && !is_inline(&tag);
    Kept {
        id: element_id(txn, owners, el, path),
        why: if deep {
            KeptWhy::TooDeep
        } else {
            KeptWhy::UnreadBlock
        },
    }
}

/// The element's read id (its stored id when it owns it), else its handle `<tag>@<path>`.
pub(super) fn element_id<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    el: &XmlElementRef,
    path: &[usize],
) -> String {
    if !schema().has_block_id(el.tag()) {
        return path_handle(el.tag(), path);
    }
    let stored = el.get_attribute(txn, "blockId").and_then(out_to_json);
    Reader::new(txn, owners, Budget::spent()).block_id(el, stored.as_ref())
}

flag! {
    /// Whether an element is a textblock.
    pub(super) enum Shape { Textblock, Block }
}

flag! {
    /// What a reduced element holds.
    pub(super) enum Holds { Unread, Nothing }
}

/// A reduced element holding unread content keeps it; one holding none stayed only because it is too tall to delete.
pub(super) fn reduced_why(holds: Holds, textblock: Shape) -> KeptWhy {
    match (holds, textblock) {
        (Holds::Nothing, _) => KeptWhy::TooDeep,
        (Holds::Unread, Shape::Textblock) => KeptWhy::UnreadInline,
        (Holds::Unread, Shape::Block) => KeptWhy::UnreadBlock,
    }
}

pub(super) fn is_inline(tag: &str) -> bool {
    schema().node(tag).is_some_and(|(_, s)| s.inline)
}

/// Block ids in `before` (document order) that neither `next` nor the kept elements hold.
pub(super) fn deleted(before: Vec<String>, next: &Node, kept: &[Kept]) -> Vec<String> {
    let mut stay: HashSet<&str> = kept.iter().map(|k| k.id.as_str()).collect();
    let mut stack = vec![next];
    while let Some(n) = stack.pop() {
        stay.extend(n.block_id());
        stack.extend(&n.content);
    }
    before
        .into_iter()
        .filter(|id| !stay.contains(id.as_str()))
        .collect()
}

/// The block ids of `nodes` and their descendants, in document order.
pub(super) fn ids_in_order(nodes: &[Node]) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack: Vec<&Node> = nodes.iter().rev().collect();
    while let Some(n) = stack.pop() {
        out.extend(n.block_id().map(String::from));
        stack.extend(n.content.iter().rev());
    }
    out
}

/// The block ids of the page read (`read`: its top-level content, as the write reads it), filled as `read_full`
/// fills them: a node the repair made gets a derived id, a repeated id a fresh one.
fn read_ids(read: &[Node]) -> Vec<String> {
    if all_ids_set(read) {
        return ids_in_order(read);
    }
    let mut doc = Node::element("doc", Map::new(), read.to_vec());
    let mut filler = IdFiller::default();
    filler.deterministic = true;
    filler.fill(schema(), &mut doc);
    ids_in_order(&doc.content)
}

/// True when every node whose type carries an id has a valid one, none repeated (filling changes nothing).
fn all_ids_set(read: &[Node]) -> bool {
    let mut seen = HashSet::new();
    let mut stack: Vec<&Node> = read.iter().collect();
    while let Some(n) = stack.pop() {
        let own = n
            .block_id()
            .filter(|id| is_block_id(id) && seen.insert(*id));
        if schema().has_block_id(&n.kind) && own.is_none() {
            return false;
        }
        stack.extend(&n.content);
    }
    true
}
