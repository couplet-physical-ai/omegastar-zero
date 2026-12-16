// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The Yjs mapping (y-prosemirror as implemented by `@tiptap/y-tiptap` 3.3.0) over yrs 0.28.
//! Block-id policy and concurrency: see the crate README (`crates/omz-docmodel/README.md`).
mod budget;
mod damage;
mod emit;
mod held;
mod inline_guard;
mod kids;
mod lis;
mod read;
mod text;
mod units;
mod values;
mod write;

use crate::model::{Doc, Node};
use crate::render::Standins;
use crate::repair::repair_counted;
use budget::{Budget, settle};
use read::{Owners, Reader};
use serde_json::{Map, Value};
use std::collections::HashMap;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ReadTxn, TransactionMut, Xml, XmlElementRef, XmlFragmentRef};

use crate::render::ReadKind;
use crate::repair::NewIds;
pub use damage::{Damage, UnknownElement};
pub(crate) use held::held_ids;
pub use inline_guard::{
    AttrReplaced, Kept, KeptWhy, UnreadBlock, UnreadInline, WriteSource, Written,
    check_unread_inline, write_y_checked, write_y_checked_by_reading,
};
pub(crate) use lis::longest_increasing;
use std::slice;
pub use write::deep::MAX_YJS_DELETE_DEPTH;
pub(crate) use write::deep::too_deep_to_delete;
pub use write::write_y;
pub(crate) use write::write_y_replacing;

/// The page's `XmlFragment` name (Tiptap Collaboration's default `field`).
pub const FRAGMENT: &str = "default";

/// Reads the fragment as a valid document. Never fails: unknown nodes are dropped (like the editor), bad attrs
/// reset to their defaults, broken structure repaired.
pub fn read_y(txn: &impl ReadTxn, frag: &XmlFragmentRef) -> Doc {
    read_with_aliases(txn, frag).0
}

/// `read_y` plus the derived-id aliases (derived id → the id the block reads), for resolving block ops.
pub fn read_with_aliases(
    txn: &impl ReadTxn,
    frag: &XmlFragmentRef,
) -> (Doc, HashMap<String, String>) {
    let r = read_full(txn, frag);
    (r.doc, r.aliases)
}

/// One read of a page: the document, derived-id aliases, and what could not be read as stored.
#[derive(Clone, Debug)]
pub struct PageRead {
    pub doc: Doc,
    pub aliases: HashMap<String, String>,
    pub damage: Damage,
}

impl PageRead {
    /// True when the page budget stopped the read (`damage.cut`): the page holds more than `doc` shows.
    pub fn was_cut(&self) -> bool {
        self.damage.cut.is_some()
    }
}

/// Reads the fragment like `read_y`, keeping the aliases and the damage report.
pub fn read_full(txn: &impl ReadTxn, frag: &XmlFragmentRef) -> PageRead {
    let owners = Owners::scan(txn, frag);
    settle(|start| {
        let (doc, reader) = read_page(txn, frag, &owners, start, None);
        let size = budget::size(slice::from_ref(doc.root()));
        let used = reader.budget.used();
        (
            PageRead {
                doc,
                aliases: reader.aliases,
                damage: reader.damage,
            },
            size,
            used,
        )
    })
}

/// `read_full` for display (`crate::render`): the repaired root with markers where its stand-ins were, and the
/// damage. Markers do not count against `MAX_NODES`, so the read stops where `read_full` does.
pub(crate) fn read_marked(
    txn: &impl ReadTxn,
    frag: &XmlFragmentRef,
    standins: &Standins,
) -> (Node, Damage) {
    let owners = Owners::scan(txn, frag);
    settle(|start| {
        let (doc, reader) = read_page(txn, frag, &owners, start, Some(standins));
        let (root, markers) =
            standins.swap(doc.into_node(), ReadKind::from(reader.damage.cut.is_some()));
        let size = budget::size(slice::from_ref(&root)).saturating_sub(markers);
        let used = reader.budget.used();
        ((root, reader.damage), size, used)
    })
}

/// One read of the page from `start`: the repaired document and the reader holding aliases, damage and budget.
fn read_page<'a, T: ReadTxn>(
    txn: &'a T,
    frag: &XmlFragmentRef,
    owners: &'a Owners,
    start: Budget,
    render: Option<&'a Standins>,
) -> (Doc, Reader<'a, T>) {
    let mut walker = Reader::new(txn, owners, start).rendering(render);
    let content = walker.children(frag, 2);
    walker.finish();
    let (doc, fixes) = repair_counted(
        Node::element("doc", Map::new(), content),
        NewIds::Deterministic,
    );
    walker.damage.add_fixes(fixes);
    walker.damage.oversized_tables = super::text::oversized_tables(doc.root());
    (doc, walker)
}

/// Stores the id each block reads onto every block whose stored `blockId` differs; returns how many. A concurrent
/// id from the editor plugin wins or loses last-writer-wins; the derived id stays resolvable as an alias.
pub fn ensure_block_ids(txn: &mut TransactionMut<'_>, frag: &XmlFragmentRef) -> usize {
    let mut todo: Vec<(XmlElementRef, String)> = Vec::new();
    {
        let owners = Owners::scan(&*txn, frag);
        let mut reader = Reader::new(&*txn, &owners, Budget::spent());
        collect_missing(&mut reader, &*txn, frag, &mut todo, 2);
    }
    for (el, id) in &todo {
        el.insert_attribute(txn, "blockId", id.clone());
    }
    todo.len()
}

fn collect_missing<T: ReadTxn, F: XmlFragment>(
    reader: &mut Reader<'_, T>,
    txn: &T,
    parent: &F,
    todo: &mut Vec<(XmlElementRef, String)>,
    depth: usize,
) {
    if depth > super::validate::MAX_DEPTH {
        return;
    }
    for child in parent.children(txn) {
        let XmlOut::Element(el) = child else { continue };
        if super::schema::schema().has_block_id(el.tag()) {
            let stored = el.get_attribute(txn, "blockId");
            let fits = stored
                .clone()
                .is_none_or(|v| write::deep::value_fits(txn, v));
            let current = stored.and_then(values::out_to_json);
            let id = reader.block_id(&el, current.as_ref());
            if fits && current.as_ref().and_then(Value::as_str) != Some(id.as_str()) {
                todo.push((el.clone(), id));
            }
        }
        collect_missing(reader, txn, &el, todo, depth + 1);
    }
}
