// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Document → Yjs with minimal change: blocks matched by blockId keep their Yjs items and are updated in place.
//! Content the reader could not read is never deleted, moved or rewritten (crate README).
mod anchors;
pub(super) mod deep;
mod keep;
mod plan;
mod track;

use super::budget::{Budget, settle, size};
use super::emit::set_attr;
use super::inline_guard::Hints;
use super::kids::{Kids, read_kids};
use super::lis::longest_increasing;
use super::read::Owners;
use super::text::update_inline_hinted;
use crate::model::{Doc, Node};
use crate::schema::schema;
use crate::yjs::write::track::Visit;
use keep::Keeper;
use std::collections::{HashMap, HashSet};
use std::iter;
use track::Track;
pub(super) use track::{Fixed, Reduced, fix_of};
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ID, ReadTxn, TransactionMut, XmlElementRef, XmlFragmentRef};

/// Makes the fragment hold `doc`, touching only what differs. A block holding content the reader could not read
/// that `doc` drops, retypes or moves stays where it is, reduced to that content.
pub fn write_y(txn: &mut TransactionMut<'_>, frag: &XmlFragmentRef, doc: &Doc) {
    write_y_hinted(txn, frag, doc, None);
}

/// `write_y` placing unknown inline elements where the written source had its markers (`write_y_checked`); returns
/// the items of the elements it reduced (kept in place, not paired with `doc`).
pub(crate) fn write_y_hinted(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    doc: &Doc,
    hints: Option<&Hints>,
) -> HashSet<ID> {
    let held = super::held::held_ids(&*txn, frag);
    let none: Option<Veto<'_, ()>> = None;
    write_with(txn, frag, doc, ((&HashSet::new(), held), hints), none).unwrap_or_default()
}

/// The page read a write starts from: block-id owners and the page's top-level children (`write_y_checked` reads
/// it once, for its check and its write).
pub(super) struct Pre {
    pub owners: Owners,
    pub kids: Kids,
}

impl Pre {
    pub(super) fn read<T: ReadTxn>(txn: &T, frag: &XmlFragmentRef) -> Pre {
        let owners = Owners::scan(txn, frag);
        let kids = root_kids(txn, &owners, frag);
        Pre { owners, kids }
    }
}

/// What a tracked write did: the elements it reduced and inserted, and the blocks whose attr fix it may have changed.
#[derive(Default)]
pub(super) struct Wrote {
    pub reduced: Vec<Reduced>,
    pub fixed: Vec<Fixed>,
    pub inserted: Vec<XmlElementRef>,
}

/// `write_y_hinted` from `pre` (read before the write, nothing written since), noting what it did.
pub(super) fn write_y_tracked(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    doc: &Doc,
    hints: &Hints,
    pre: &Pre,
) -> Wrote {
    let held = super::held::held_ids(&*txn, frag);
    let deleted = HashSet::new();
    let mut cx = Cx::new(&pre.owners, (&deleted, held), Some(hints));
    cx.track = Some(Track::new(doc.root()));
    let none: Option<Veto<'_, ()>> = None;
    run(txn, frag, (doc, &pre.kids), cx, none)
        .map_or_else(|()| Wrote::default(), |mut cx| cx.wrote())
}

/// Sees the read ids of every block holding unread content before anything is written; an error stops the write.
pub(crate) type Veto<'v, E> = &'v dyn Fn(&HashSet<String>) -> Result<(), E>;

/// What a write knows besides the two documents.
pub(super) struct Cx<'a> {
    pub owners: &'a Owners,
    /// Read ids of blocks deleted by id (block op `delete`): they go with everything inside, unread content too.
    pub deleted: &'a HashSet<String>,
    /// Ids stored on unread elements: a new element never takes one (it gets a fresh id instead).
    pub held: HashSet<String>,
    pub keep: Keeper,
    /// Where the source put markers for unknown inline elements, per block id.
    pub hints: Option<&'a Hints>,
    /// The items of the elements reduced so far.
    pub reduced: HashSet<ID>,
    /// What the write did, for `Written` (`write_y_checked` only).
    track: Option<Track>,
}

impl<'a> Cx<'a> {
    fn new(
        owners: &'a Owners,
        (deleted, held): (&'a HashSet<String>, HashSet<String>),
        hints: Option<&'a Hints>,
    ) -> Self {
        let (keep, reduced) = (Keeper::default(), HashSet::new());
        Cx {
            owners,
            deleted,
            held,
            keep,
            hints,
            reduced,
            track: None,
        }
    }

    /// Enters an element the write edits (`id`: its read id); true when the tracker must `leave` it.
    fn enter(&mut self, at: (&XmlElementRef, Budget, usize), id: Option<&str>) -> bool {
        self.track.as_mut().is_some_and(|t| t.enter(at, id))
    }

    fn leave(&mut self, entered: Visit) {
        if let Some(t) = &mut self.track {
            t.leave(entered);
        }
    }

    /// The write is about to edit the fix scope of the innermost block entered.
    fn changed<T: ReadTxn>(&mut self, txn: &T) {
        if let Some(t) = &mut self.track {
            t.changed(txn, self.owners);
        }
    }

    /// Notes reduced child `k` of `kids` (at `depth`) with whether it holds unread content, before it is reduced.
    fn note_reduced<T: ReadTxn>(
        &mut self,
        txn: &T,
        kids: &Kids,
        (k, depth): (usize, usize),
        el: &XmlElementRef,
    ) {
        if self.track.is_none() {
            return;
        }
        let holds = keep::holds(txn, self, kids, (k, depth));
        if let Some(t) = &mut self.track {
            t.reduced.push(Reduced {
                el: el.clone(),
                holds,
            });
        }
    }

    fn wrote(&mut self) -> Wrote {
        let t = self.track.take();
        let (reduced, fixed) = t.map_or_default(|t| (t.reduced, t.fixed));
        Wrote {
            reduced,
            fixed,
            inserted: self.keep.take_inserted(),
        }
    }
}

/// `write_y` for block ops: the blocks with read ids in `deleted` are removed whole (`held`: see `held_ids`), and
/// `veto`, when given, may refuse the write once it knows which blocks hold unread content.
pub(crate) fn write_y_replacing<E>(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    doc: &Doc,
    (deleted, held): (&HashSet<String>, HashSet<String>),
    veto: Option<Veto<'_, E>>,
) -> Result<(), E> {
    write_with(txn, frag, doc, ((deleted, held), None), veto).map(drop)
}

fn write_with<E>(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    doc: &Doc,
    ((deleted, held), hints): ((&HashSet<String>, HashSet<String>), Option<&Hints>),
    veto: Option<Veto<'_, E>>,
) -> Result<HashSet<ID>, E> {
    let pre = Pre::read(&*txn, frag);
    let cx = Cx::new(&pre.owners, (deleted, held), hints);
    Ok(run(txn, frag, (doc, &pre.kids), cx, veto)?.reduced)
}

/// Writes `doc` over the page's top-level children `kids` (as read before anything is written).
fn run<'a, E>(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    (doc, kids): (&Doc, &Kids),
    mut cx: Cx<'a>,
    veto: Option<Veto<'_, E>>,
) -> Result<Cx<'a>, E> {
    if let Some(veto) = veto {
        veto(&cx.keep.holder_ids(&*txn, cx.owners, kids))?;
    }
    if kids.partial() && same_list(&kids.read, doc.blocks()) {
        return Ok(cx);
    }
    reconcile(txn, &mut cx, frag, kids, doc.blocks(), 2);
    cx.keep.reissue(txn, &cx.held);
    Ok(cx)
}

/// The page's top-level children, read with the node limit the page read settles on.
pub(super) fn root_kids<T: ReadTxn>(txn: &T, owners: &Owners, frag: &XmlFragmentRef) -> Kids {
    settle(|start| {
        let kids = read_kids(txn, owners, (frag, "doc"), 2, start);
        let (size, used) = (1 + size(&kids.read), kids.end.used());
        (kids, size, used)
    })
}

/// Brings the children (at `depth`) of `parent` from `kids` to `new`; unpaired holders stay, reduced, and so do
/// children too tall for yrs to delete (`deep`).
#[expect(
    clippy::too_many_arguments,
    reason = "each argument is an independent input; a struct would only rename them"
)]
fn reconcile<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    parent: &F,
    kids: &Kids,
    new: &[Node],
    depth: usize,
) {
    let pair = pairs(&*txn, cx, kids, new, depth);
    for (k, j) in pair
        .iter()
        .enumerate()
        .filter_map(|(k, j)| Some((k, (*j)?)))
    {
        let (Some(kid), Some(o), Some(n)) = (kids.kids.get(k), kids.node(k), new.get(j)) else {
            continue;
        };
        if let (XmlOut::Element(el), true) = (&kid.y, kids.in_place(k)) {
            update_element(txn, cx, (el, kid.inner), (o, n), depth);
        }
    }
    let tall = deep::tall(&*txn, kids, &pair);
    let reduce = keep::reduced(&*txn, cx, kids, (&pair, &tall), depth);
    for (k, (kid, _)) in kids
        .kids
        .iter()
        .zip(&reduce)
        .enumerate()
        .filter(|(_, (_, r))| **r)
    {
        if let XmlOut::Element(el) = &kid.y {
            cx.reduced.insert(super::values::item_id(el));
            cx.note_reduced(&*txn, kids, (k, depth), el);
            keep::reduce(txn, cx, (el, kid.inner), depth);
        }
    }
    let stay: Vec<bool> = reduce.iter().zip(&tall).map(|(r, t)| *r || *t).collect();
    let plan = plan::plan(kids, (&pair, &stay), new);
    if let Some(t) = &mut cx.track {
        t.deleting(&*txn, cx.owners, kids, (plan.deleted(), depth));
    }
    plan::execute(txn, cx, parent, &plan);
}

/// Pairs old child → new node: equal ones anchor (the longest run in order, holders first when one is at stake),
/// then in each gap the same blockId (or, id-less, the next of the same kind) is paired to update in place.
fn pairs<T: ReadTxn>(
    txn: &T,
    cx: &mut Cx<'_>,
    kids: &Kids,
    new: &[Node],
    depth: usize,
) -> Vec<Option<usize>> {
    let exact = exact_pairs(kids, new);
    let pair = fill_gaps(kids, new, &longest_increasing(&exact));
    let displaced = keep::displaced(txn, cx, kids, (new, &pair), depth);
    if displaced.is_empty() {
        return pair;
    }
    let anchors = anchors::heaviest(txn, cx, kids, (&exact, &displaced), depth);
    fill_gaps(kids, new, &anchors)
}

fn fill_gaps(kids: &Kids, new: &[Node], anchors: &[(usize, usize)]) -> Vec<Option<usize>> {
    let mut pair: Vec<Option<usize>> = vec![None; kids.kids.len()];
    let mut from = (0, 0);
    for &(i, j) in anchors
        .iter()
        .chain(iter::once(&(kids.kids.len(), new.len())))
    {
        for (a, b) in longest_increasing(&gap_pairs(kids, (from.0, i), new, (from.1, j))) {
            if let Some(p) = pair.get_mut(a) {
                *p = Some(b);
            }
        }
        if let Some(p) = pair.get_mut(i) {
            *p = Some(j);
        }
        from = (i + 1, j + 1);
    }
    pair
}

/// Pairs (old i, new j) that read the same and whose blockIds agree, in old order.
fn exact_pairs(kids: &Kids, new: &[Node]) -> Vec<(usize, usize)> {
    let by_id: HashMap<&str, usize> = new
        .iter()
        .enumerate()
        .filter_map(|(j, n)| n.block_id().map(|id| (id, j)))
        .collect();
    let mut pairs = Vec::new();
    let mut cursor = 0;
    for i in 0..kids.kids.len() {
        let Some(o) = kids.node(i) else { continue };
        let j = match o.block_id() {
            Some(id) => by_id.get(id).copied(),
            None => new
                .get(cursor..)
                .and_then(|rest| rest.iter().position(|n| same_read(o, n)))
                .map(|p| p + cursor),
        };
        if let Some(j) = j.filter(|&j| new.get(j).is_some_and(|n| same_read(o, n))) {
            pairs.push((i, j));
            cursor = j + 1;
        }
    }
    pairs
}

/// In-place candidates inside one gap: same blockId and kind, or (id-less) the next node of the same kind.
#[expect(
    clippy::many_single_char_names,
    reason = "single letters follow the arithmetic notation of the algorithm"
)]
fn gap_pairs(
    kids: &Kids,
    (a, b): (usize, usize),
    new: &[Node],
    (c, d): (usize, usize),
) -> Vec<(usize, usize)> {
    let span = new.get(c..d).unwrap_or(&[]);
    let by_id: HashMap<&str, usize> = span
        .iter()
        .enumerate()
        .filter_map(|(j, n)| n.block_id().map(|id| (id, j + c)))
        .collect();
    let mut pairs = Vec::new();
    let mut next_free = c;
    for k in (a..b).filter(|&k| kids.in_place(k)) {
        let Some(o) = kids.node(k) else { continue };
        let j = match o.block_id() {
            Some(id) => by_id
                .get(id)
                .copied()
                .filter(|&j| new.get(j).is_some_and(|n| n.kind == o.kind)),
            None => new
                .get(next_free..d)
                .and_then(|rest| {
                    rest.iter()
                        .position(|n| n.block_id().is_none() && n.kind == o.kind)
                })
                .map(|p| p + next_free),
        };
        if let Some(j) = j {
            pairs.push((k, j));
            next_free = next_free.max(j + 1);
        }
    }
    pairs.sort_unstable();
    pairs
}

/// Brings one element (at `depth`) from `old` to `new` (same kind): changed attrs, then children, read from `inner`
/// (where the page read stood at its first child), so the read stops where `read_y` stopped.
fn update_element(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    (el, inner): (&XmlElementRef, Budget),
    (old, new): (&Node, &Node),
    depth: usize,
) {
    if same_read(old, new) {
        return;
    }
    let entered = cx.enter((el, inner, depth), old.block_id());
    let mut set = new
        .attrs
        .iter()
        .filter(|(k, v)| old.attrs.get(*k) != Some(*v))
        .peekable();
    if set.peek().is_some() {
        cx.changed(&*txn);
    }
    for (k, v) in set {
        set_attr(txn, el, k, v);
    }
    if !same_list(&old.content, &new.content) {
        update_content(txn, cx, (el, inner), new, depth);
    }
    cx.leave(Visit::from(entered));
}

/// Brings the children of `el` (a `new.kind` at `depth`, read from `inner`) to `new`'s content.
fn update_content(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    (el, inner): (&XmlElementRef, Budget),
    new: &Node,
    depth: usize,
) {
    if textlike(&new.kind) {
        cx.changed(&*txn);
        let hint = cx.hints.zip(new.block_id()).and_then(|(h, id)| h.get(id));
        update_inline_hinted(
            txn,
            cx.owners,
            (el, inner),
            (&new.kind, depth),
            (&new.content, hint),
        );
        return;
    }
    let kids = read_kids(&*txn, cx.owners, (el, &new.kind), depth + 1, inner);
    reconcile(txn, cx, el, &kids, &new.content, depth + 1);
}

/// A node type whose children are inline content (or code text): edited run by run, never as blocks.
fn textlike(kind: &str) -> bool {
    schema()
        .node(kind)
        .is_some_and(|(_, s)| s.inline_content(schema()) || s.code)
}

/// `old` (as read from Yjs) reads as `new`. A node the reader created (a filler, with no blockId) matches
/// whatever id the read document gave it.
fn same_read(old: &Node, new: &Node) -> bool {
    old.kind == new.kind
        && old.text == new.text
        && old.marks == new.marks
        && same_attrs(old, new)
        && same_list(&old.content, &new.content)
}

fn same_list(old: &[Node], new: &[Node]) -> bool {
    old.len() == new.len() && old.iter().zip(new).all(|(a, b)| same_read(a, b))
}

fn same_attrs(old: &Node, new: &Node) -> bool {
    if old.attrs.get("blockId").is_some_and(|v| !v.is_null()) {
        return old.attrs == new.attrs;
    }
    let others = |n: &Node| n.attrs.keys().filter(|k| *k != "blockId").count();
    others(old) == others(new)
        && old
            .attrs
            .iter()
            .filter(|(k, _)| *k != "blockId")
            .all(|(k, v)| new.attrs.get(k) == Some(v))
}
