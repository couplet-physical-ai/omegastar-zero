// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What a tracked write did, for `write_y_checked`'s `Written`: the elements it reduced and, per block whose attr
//! fix it may have changed (its fix scope edited, or deleted with its id written again), that fix before the write.
use super::keep::read_id;
use crate::model::Node;
use crate::repair::NewIds;
use crate::repair::repair_counted;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Budget;
use crate::yjs::kids::{Kid, Kids};
use crate::yjs::read::{Owners, Reader};
use crate::yjs::values::{item_id, out_to_json};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use yrs::types::xml::XmlOut;
use yrs::{ID, ReadTxn, Xml, XmlElementRef};

/// An element the write reduced, and whether it holds unread content (else it stayed for being tall).
pub(in crate::yjs) struct Reduced {
    pub el: XmlElementRef,
    pub holds: bool,
}

/// A block whose first attr fix (`Damage.attr_fixes`, `why`) the write may have changed. `at`: the element, the
/// budget its children were read from and its depth; `None` when deleted and maybe written again (re-created).
pub(in crate::yjs) struct Fixed {
    pub id: String,
    pub why: String,
    pub at: Option<(XmlElementRef, Budget, usize)>,
}

/// The tracker a write carries in `Cx`.
pub(super) struct Track {
    pub reduced: Vec<Reduced>,
    pub fixed: Vec<Fixed>,
    /// Block ids the written document holds: a deleted block carrying one may come back re-created.
    next_ids: HashSet<String>,
    /// Blocks with ids the write is updating or reducing, innermost last: whose fix scope an edit falls in.
    scope: Vec<Scope>,
    /// Blocks whose fix before the write is noted (once, before the first edit in their scope).
    seen: HashSet<ID>,
}

struct Scope {
    el: XmlElementRef,
    id: String,
    inner: Budget,
    depth: usize,
}

flag! {
    /// Whether the matching `enter` entered a block.
    pub(super) enum Visit { Entered, Skipped }
}

impl Track {
    pub(super) fn new(next: &Node) -> Track {
        let mut next_ids = HashSet::new();
        let mut stack = vec![next];
        while let Some(n) = stack.pop() {
            next_ids.extend(n.block_id().map(String::from));
            stack.extend(&n.content);
        }
        Track {
            reduced: Vec::new(),
            fixed: Vec::new(),
            next_ids,
            scope: Vec::new(),
            seen: HashSet::new(),
        }
    }

    /// Enters an element the write edits (read id `id`); true when it is a block with an id (`leave` pops it).
    pub(super) fn enter(
        &mut self,
        (el, inner, depth): (&XmlElementRef, Budget, usize),
        id: Option<&str>,
    ) -> bool {
        let Some(id) = id.filter(|_| schema().has_block_id(el.tag())) else {
            return false;
        };
        self.scope.push(Scope {
            el: el.clone(),
            id: id.to_string(),
            inner,
            depth,
        });
        true
    }

    pub(super) fn leave(&mut self, entered: Visit) {
        if entered == Visit::Entered {
            self.scope.pop();
        }
    }

    /// The write is about to edit the fix scope of the innermost block entered: notes its fix as it stands (once).
    pub(super) fn changed<T: ReadTxn>(&mut self, txn: &T, owners: &Owners) {
        let Some(s) = self.scope.last() else { return };
        if !self.seen.insert(item_id(&s.el)) {
            return;
        }
        if let Some(why) = fix_of(txn, owners, (&s.el, s.inner, s.depth), &s.id) {
            let at = Some((s.el.clone(), s.inner, s.depth));
            self.fixed.push(Fixed {
                id: s.id.clone(),
                why,
                at,
            });
        }
    }

    /// Before the children (at `depth`) of `kids` marked `gone` are deleted: an id-less one is in the enclosing
    /// block's fix scope; one holding an id the written document holds may come back re-created.
    pub(super) fn deleting<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        kids: &Kids,
        (gone, depth): (&[bool], usize),
    ) {
        let mut scoped = false;
        for (k, kid) in kids
            .kids
            .iter()
            .enumerate()
            .filter(|(k, _)| gone.get(*k).copied().unwrap_or(false))
        {
            scoped |= !carries_id(&kid.y);
            if kids.node(k).is_none_or(|n| self.holds_next_id(n)) {
                self.recreated(txn, owners, kid, depth);
            }
        }
        if scoped {
            self.changed(txn, owners);
        }
    }

    fn holds_next_id(&self, n: &Node) -> bool {
        let mut stack = vec![n];
        while let Some(n) = stack.pop() {
            if n.block_id().is_some_and(|id| self.next_ids.contains(id)) {
                return true;
            }
            stack.extend(&n.content);
        }
        false
    }

    /// Notes the fixes of the blocks in a deleted child whose ids the written document holds.
    fn recreated<T: ReadTxn>(&mut self, txn: &T, owners: &Owners, kid: &Kid, depth: usize) {
        let XmlOut::Element(el) = &kid.y else { return };
        let id = if carries_id(&kid.y) {
            read_id(txn, owners, el)
        } else {
            None
        };
        let fixes = fixes_in(txn, owners, (el, kid.inner, depth), id.as_deref());
        for (id, why) in fixes
            .into_iter()
            .filter(|(id, _)| self.next_ids.contains(id))
        {
            self.fixed.push(Fixed { id, why, at: None });
        }
    }
}

fn carries_id(y: &XmlOut) -> bool {
    matches!(y, XmlOut::Element(e) if schema().has_block_id(e.tag()))
}

/// The first attr fix the page read reports for block `id`, the element `el` at `depth` (its children read from
/// `inner`): `el` read and repaired on its own, as the page read reads and repairs it.
pub(in crate::yjs) fn fix_of<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    at: (&XmlElementRef, Budget, usize),
    id: &str,
) -> Option<String> {
    fixes_in(txn, owners, at, Some(id)).remove(id)
}

/// Block id → first attr fix of `el` and the blocks in it (`id`: its read id when its type carries one).
fn fixes_in<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    (el, inner, depth): (&XmlElementRef, Budget, usize),
    id: Option<&str>,
) -> BTreeMap<String, String> {
    let mut attrs: Map<String, Value> = el
        .attributes(txn)
        .filter(|(k, _)| *k != "ychange")
        .filter_map(|(k, v)| Some((k.to_string(), out_to_json(v)?)))
        .collect();
    if let Some(id) = id {
        attrs.insert("blockId".into(), Value::String(id.to_string()));
    }
    let content = if depth >= MAX_DEPTH {
        Vec::new()
    } else {
        Reader::new(txn, owners, inner).children(el, depth + 1)
    };
    repair_counted(
        Node::element(el.tag(), attrs, content),
        NewIds::Deterministic,
    )
    .1
    .by_block
}
