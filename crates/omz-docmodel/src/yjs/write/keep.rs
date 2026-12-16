// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Holders: read blocks with content the reader could not read inside, at any depth. A write never removes such
//! content: a holder the new document drops, retypes or moves stays in place, reduced to it (README).
use super::{Cx, reconcile, textlike};
use crate::ids;
use crate::model::Node;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Budget;
use crate::yjs::kids::{Kids, Old, read_kids};
use crate::yjs::read;
use crate::yjs::read::{Owners, Reader};
use crate::yjs::text::{has_unread, update_inline};
use crate::yjs::values::{item_id, out_to_json};
use crate::yjs::write::track::Visit;
use std::collections::{HashMap, HashSet};
use std::iter;
use std::mem;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ID, ReadTxn, TransactionMut, Xml, XmlElementRef};

/// What one write learned about holders: which elements hold unread content, which holders it kept in place
/// (their ids), and the elements it inserted (checked against those ids at the end).
#[derive(Default)]
pub(in crate::yjs) struct Keeper {
    memo: HashMap<ID, bool>,
    kept: HashSet<String>,
    inserted: Vec<XmlElementRef>,
}

impl Keeper {
    /// Read ids of every holder among `kids` (the page's top-level children) and below.
    pub(crate) fn holder_ids<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        kids: &Kids,
    ) -> HashSet<String> {
        let mut out = HashSet::new();
        self.scan(txn, owners, (kids, 2), &mut out);
        out
    }

    /// True when child `k` of `kids` (at `depth`) is unread or holds unread content.
    fn kid<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        kids: &Kids,
        (k, depth): (usize, usize),
    ) -> bool {
        let Some(kid) = kids.kids.get(k) else {
            return false;
        };
        match (&kid.old, &kid.y) {
            (Old::Keep, _) => true,
            (_, XmlOut::Element(el)) => self.element(txn, owners, el, (depth, kid.inner)),
            _ => false,
        }
    }

    fn element<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        el: &XmlElementRef,
        at: (usize, Budget),
    ) -> bool {
        match self.memo.get(&item_id(el)) {
            Some(v) => *v,
            None => self.scan_element(txn, owners, el, at, &mut HashSet::new()),
        }
    }

    /// Whether any of `kids` is unread or holds unread content; collects the read ids of the holders among them.
    fn scan<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        (kids, depth): (&Kids, usize),
        out: &mut HashSet<String>,
    ) -> bool {
        let mut any = false;
        for kid in &kids.kids {
            any |= match (&kid.old, &kid.y) {
                (Old::Keep, _) => true,
                (_, XmlOut::Element(el)) => {
                    self.scan_element(txn, owners, el, (depth, kid.inner), out)
                }
                _ => false,
            };
        }
        any
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "each argument is an independent input; a struct would only rename them"
    )]
    fn scan_element<T: ReadTxn>(
        &mut self,
        txn: &T,
        owners: &Owners,
        el: &XmlElementRef,
        (depth, inner): (usize, Budget),
        out: &mut HashSet<String>,
    ) -> bool {
        let tag = el.tag().to_string();
        let holds = if schema().node(&tag).is_none() {
            true
        } else if depth >= MAX_DEPTH {
            !read::fits_at_limit(txn, el)
        } else if textlike(&tag) {
            has_unread(txn, owners, (el, inner), (&tag, depth))
        } else {
            let kids = read_kids(txn, owners, (el, &tag), depth + 1, inner);
            self.scan(txn, owners, (&kids, depth + 1), out)
        };
        self.memo.insert(item_id(el), holds);
        if holds {
            out.extend(read_id(txn, owners, el));
        }
        holds
    }

    pub(crate) fn inserted(&mut self, el: XmlElementRef) {
        self.inserted.push(el);
    }

    /// The elements the write inserted (each with what it holds).
    pub(crate) fn take_inserted(&mut self) -> Vec<XmlElementRef> {
        mem::take(&mut self.inserted)
    }

    /// Gives a fresh id to every inserted element carrying the id of a holder kept in place (a moved or retyped
    /// copy of it), so ids stay unique and the holder keeps its own.
    pub(crate) fn reissue(&mut self, txn: &mut TransactionMut<'_>, held: &HashSet<String>) {
        if self.kept.is_empty() {
            return;
        }
        let mut stack = self.inserted.clone();
        while let Some(el) = stack.pop() {
            let stored = el.get_attribute(&*txn, "blockId").and_then(out_to_json);
            if stored
                .as_ref()
                .and_then(|v| v.as_str())
                .is_some_and(|id| self.kept.contains(id))
            {
                let taken = |id: &String| self.kept.contains(id) || held.contains(id);
                let fresh = iter::repeat_with(ids::new_block_id).find(|id| !taken(id));
                el.insert_attribute(txn, "blockId", fresh.unwrap_or_default());
            }
            stack.extend(el.children(&*txn).filter_map(|c| {
                if let XmlOut::Element(e) = c {
                    Some(e)
                } else {
                    None
                }
            }));
        }
    }
}

/// The element's id as the reader reads it (its stored id when it owns it, else the derived one).
pub(super) fn read_id<T: ReadTxn>(txn: &T, owners: &Owners, el: &XmlElementRef) -> Option<String> {
    if !schema().has_block_id(el.tag()) {
        return None;
    }
    let stored = el.get_attribute(txn, "blockId").and_then(out_to_json);
    Some(Reader::new(txn, owners, Budget::spent()).block_id(el, stored.as_ref()))
}

/// Unpaired holders `new` has here (same id and type) but the plain anchors left out: (old child, new index).
pub(super) fn displaced<T: ReadTxn>(
    txn: &T,
    cx: &mut Cx<'_>,
    kids: &Kids,
    (new, pair): (&[Node], &[Option<usize>]),
    depth: usize,
) -> Vec<(usize, usize)> {
    let by_id: HashMap<&str, usize> = new
        .iter()
        .enumerate()
        .filter_map(|(j, n)| n.block_id().map(|id| (id, j)))
        .collect();
    let mut out = Vec::new();
    for k in (0..kids.kids.len())
        .filter(|&k| pair.get(k).is_some_and(Option::is_none) && kids.in_place(k))
    {
        let Some(o) = kids.node(k) else { continue };
        let j = o.block_id().and_then(|id| by_id.get(id).copied());
        let Some(j) = j.filter(|&j| new.get(j).is_some_and(|n| n.kind == o.kind)) else {
            continue;
        };
        if holds(txn, cx, kids, (k, depth)) {
            out.push((k, j));
        }
    }
    out
}

/// True when child `k` of `kids` (at `depth`) is unread or holds unread content.
pub(super) fn holds<T: ReadTxn>(txn: &T, cx: &mut Cx<'_>, kids: &Kids, at: (usize, usize)) -> bool {
    cx.keep.kid(txn, cx.owners, kids, at)
}

/// Per child: an unpaired read holder, or a child too `tall` for yrs to delete, not deleted by id: it stays, reduced.
pub(super) fn reduced<T: ReadTxn>(
    txn: &T,
    cx: &mut Cx<'_>,
    kids: &Kids,
    (pair, tall): (&[Option<usize>], &[bool]),
    depth: usize,
) -> Vec<bool> {
    let mut out = vec![false; kids.kids.len()];
    for (k, kid) in kids.kids.iter().enumerate() {
        let XmlOut::Element(el) = &kid.y else {
            continue;
        };
        if pair.get(k).is_some_and(Option::is_some) || matches!(kid.old, Old::Keep) {
            continue;
        }
        let by_id = read_id(txn, cx.owners, el).is_some_and(|id| cx.deleted.contains(&id));
        let reduce =
            !by_id && (tall.get(k).copied().unwrap_or(false) || holds(txn, cx, kids, (k, depth)));
        if let Some(o) = out.get_mut(k) {
            *o = reduce;
        }
    }
    out
}

/// Reduces the holder `el` (at `depth`) to what the reader could not read: its readable content goes as the new
/// document says (nothing of it is left), unread children and holders below stay. Its ids are noted as kept.
pub(super) fn reduce(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    (el, inner): (&XmlElementRef, Budget),
    depth: usize,
) {
    let stored = el.get_attribute(&*txn, "blockId").and_then(out_to_json);
    cx.keep
        .kept
        .extend(stored.as_ref().and_then(|v| v.as_str()).map(String::from));
    let id = read_id(&*txn, cx.owners, el);
    cx.keep.kept.extend(id.clone());
    let tag = el.tag().to_string();
    if depth >= MAX_DEPTH {
        return;
    }
    let entered = cx.enter((el, inner, depth), id.as_deref());
    if textlike(&tag) {
        cx.changed(&*txn);
        update_inline(txn, cx.owners, (el, inner), (&tag, depth), &[]);
    } else {
        let kids = read_kids(&*txn, cx.owners, (el, &tag), depth + 1, inner);
        reconcile(txn, cx, el, &kids, &[], depth + 1);
    }
    cx.leave(Visit::from(entered));
}
