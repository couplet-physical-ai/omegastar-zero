// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! How tall what a Yjs element holds is (children, attribute values, text embeds and formats, nested values),
//! measured with a heap stack. yrs deletes, collects and drops recursively, so no subtree taller goes to it.
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Budget;
use crate::yjs::kids::{Kid, Kids, Old};
use crate::yjs::read::{Owners, Reader};
use crate::yjs::values::out_to_json;
use std::collections::HashSet;
use std::iter;
use yrs::types::text::Diff;
use yrs::types::text::YChange;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{Any, Array, Map, Out, ReadTxn, Text, Xml, XmlElementRef, XmlFragmentRef};

/// Most levels of shared types (elements, text, maps, arrays; the block itself is 1) a block deleted by the crate
/// may hold: twice the server's 64-level room limit, about a sixth of a 1 MiB stack in a debug build.
pub const MAX_YJS_DELETE_DEPTH: usize = 128;
/// Most nested arrays and maps in one value the crate deletes or overwrites (twice the server's 128).
const MAX_ANY_NESTING: usize = 2 * MAX_YJS_DELETE_DEPTH;

/// True when the crate may delete `y`: its shared types and the values in them stay within the limits.
pub(crate) fn fits<T: ReadTxn>(txn: &T, y: &XmlOut) -> bool {
    within(txn, Out::from(y.clone()))
}

/// True when an attribute value (or anything stored) stays within the limits, so it may be overwritten.
pub(crate) fn value_fits<T: ReadTxn>(txn: &T, v: Out) -> bool {
    within(txn, v)
}

/// Per child of `kids`: unpaired by the write, read, and too tall for yrs to delete (it stays, reduced unless
/// deleted by id; block ops refuse that delete first).
pub(crate) fn tall<T: ReadTxn>(txn: &T, kids: &Kids, pair: &[Option<usize>]) -> Vec<bool> {
    let gone = |k: &Kid, p: &Option<usize>| p.is_none() && !matches!(k.old, Old::Keep);
    kids.kids
        .iter()
        .zip(pair)
        .map(|(k, p)| gone(k, p) && !fits(txn, &k.y))
        .collect()
}

/// True when `y` holds nothing but its attributes (no child) and those fit: an inline atom the writer may delete.
pub(crate) fn bare<T: ReadTxn>(txn: &T, y: &XmlOut) -> bool {
    match y {
        XmlOut::Element(e) => e.len(txn) == 0 && attrs(txn, e).into_iter().all(|v| within(txn, v)),
        XmlOut::Text(t) => attrs(txn, t).into_iter().all(|v| within(txn, v)),
        XmlOut::Fragment(_) => false,
    }
}

/// Walks `root` with a heap stack: false once a shared type sits deeper than `MAX_YJS_DELETE_DEPTH` levels or a
/// value nests more than `MAX_ANY_NESTING` arrays and maps.
fn within<T: ReadTxn>(txn: &T, root: Out) -> bool {
    let mut stack = vec![(1usize, 0usize, root)];
    while let Some((level, nesting, v)) = stack.pop() {
        if level > MAX_YJS_DELETE_DEPTH || nesting > MAX_ANY_NESTING {
            return false;
        }
        match v {
            Out::Any(a) => stack.extend(any_kids(&a).map(|k| (level, nesting + 1, Out::Any(k)))),
            other @ (Out::YText(_)
            | Out::YArray(_)
            | Out::YMap(_)
            | Out::YXmlElement(_)
            | Out::YXmlFragment(_)
            | Out::YXmlText(_)
            | Out::YDoc(_)
            | Out::UndefinedRef(_)) => stack.extend(
                inner(txn, &other)
                    .into_iter()
                    .map(|k| (step(&k, level), 0, k)),
            ),
        }
    }
    true
}

/// The level of `k` inside a shared type at `level`: a plain value is no level of its own (yrs never recurses into
/// one to delete it; dropping it is counted as nesting).
fn step(k: &Out, level: usize) -> usize {
    if matches!(k, Out::Any(_)) {
        level
    } else {
        level + 1
    }
}

fn any_kids(a: &Any) -> Box<dyn Iterator<Item = Any> + '_> {
    match a {
        Any::Array(xs) => Box::new(xs.iter().cloned()),
        Any::Map(m) => Box::new(m.values().cloned()),
        Any::Null
        | Any::Undefined
        | Any::Bool(_)
        | Any::Number(_)
        | Any::String(_)
        | Any::Buffer(_) => Box::new(iter::empty()),
    }
}

/// What a shared type holds one level down.
fn inner<T: ReadTxn>(txn: &T, v: &Out) -> Vec<Out> {
    match v {
        Out::YXmlElement(e) => e
            .children(txn)
            .map(Out::from)
            .chain(attrs(txn, e))
            .collect(),
        Out::YXmlText(t) => attrs(txn, t)
            .into_iter()
            .chain(embeds(t.diff(txn, YChange::identity)))
            .collect(),
        Out::YXmlFragment(f) => f.children(txn).map(Out::from).collect(),
        Out::YText(t) => embeds(t.diff(txn, YChange::identity)),
        Out::YArray(a) => a.iter(txn).collect(),
        Out::YMap(m) => m.iter(txn).map(|(_, v)| v).collect(),
        Out::Any(_) | Out::YDoc(_) | Out::UndefinedRef(_) => Vec::new(),
    }
}

fn attrs<T: ReadTxn, X: Xml>(txn: &T, x: &X) -> Vec<Out> {
    x.attributes(txn).map(|(_, v)| v).collect()
}

/// A text's embedded values and its formatting values (strings hold nothing).
fn embeds(diff: Vec<Diff<YChange>>) -> Vec<Out> {
    let mut out = Vec::new();
    for d in diff {
        if !matches!(d.insert, Out::Any(Any::String(_))) {
            out.push(d.insert);
        }
        out.extend(
            d.attributes
                .into_iter()
                .flat_map(|a| a.into_values().map(Out::Any)),
        );
    }
    out
}

/// The first block (in document order) whose read id is in `deleted` and that holds more than the limits allow.
pub(crate) fn too_deep_to_delete<T: ReadTxn>(
    txn: &T,
    frag: &XmlFragmentRef,
    deleted: &HashSet<String>,
) -> Option<String> {
    if deleted.is_empty() {
        return None;
    }
    let owners = Owners::scan(txn, frag);
    let mut reader = Reader::new(txn, &owners, Budget::spent());
    let mut stack: Vec<(XmlElementRef, usize)> = elements(txn, frag)
        .into_iter()
        .rev()
        .map(|e| (e, 2))
        .collect();
    while let Some((el, depth)) = stack.pop() {
        if depth >= MAX_DEPTH || schema().node(el.tag()).is_none() {
            continue;
        }
        match read_id(&mut reader, txn, &el).filter(|id| deleted.contains(id)) {
            Some(id) if !fits(txn, &XmlOut::Element(el.clone())) => return Some(id),
            Some(_) => {}
            None => stack.extend(elements(txn, &el).into_iter().rev().map(|e| (e, depth + 1))),
        }
    }
    None
}

fn read_id<T: ReadTxn>(reader: &mut Reader<'_, T>, txn: &T, el: &XmlElementRef) -> Option<String> {
    if !schema().has_block_id(el.tag()) {
        return None;
    }
    let stored = el.get_attribute(txn, "blockId").and_then(out_to_json);
    Some(reader.block_id(el, stored.as_ref()))
}

fn elements<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F) -> Vec<XmlElementRef> {
    parent
        .children(txn)
        .filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        })
        .collect()
}
