// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Inline content: text runs are `XmlText`, atoms are elements. An element the reader cannot show as itself (unknown,
//! missing a required attr, in code, holding children or deep values) is opaque: kept, only runs between are edited.
mod place;

use super::budget::Budget;
use super::emit::{insert_node, mark_attrs, set_attr};
use super::read::{Owners, RawKid, Reader};
use super::units::{
    Piece, common_prefix, common_suffix, offset_len, pieces, same_units, slice, total,
};
use super::write::deep::bare;
use crate::model::Node;
use crate::repair::{repair_children_at, repair_children_raw};
use crate::schema::schema;
use place::{Cut, placements, windows};
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{OffsetKind, ReadTxn, Text, TransactionMut, XmlElementRef, XmlTextPrelim, XmlTextRef};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Text,
    Atom,
    Opaque,
}

/// One Yjs child of a textblock and what it reads as (`unread`: an element not read as itself, or nothing read).
struct Seg {
    y: XmlOut,
    kind: Kind,
    read: Vec<Node>,
    unread: bool,
}

/// True when the textblock `el` (a `kind` at `depth`, read from `inner`) holds a child the reader did not read as
/// itself. Text runs never count (the offset kind only tells exact runs apart).
pub(super) fn has_unread<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    (el, inner): (&XmlElementRef, Budget),
    (kind, depth): (&str, usize),
) -> bool {
    read_segs(
        txn,
        (owners, inner),
        el,
        (kind, depth + 1),
        Some(OffsetKind::Bytes),
    )
    .iter()
    .any(|s| s.unread)
}

/// Brings the inline children of `el` (a `kind` element at `depth`, read from the budget `inner`) to `new`, editing
/// only what differs.
pub(super) fn update_inline(
    txn: &mut TransactionMut<'_>,
    owners: &Owners,
    at: (&XmlElementRef, Budget),
    kd: (&str, usize),
    new: &[Node],
) {
    update_inline_hinted(txn, owners, at, kd, (new, None));
}

/// `update_inline` with `hint`: the unit offsets in `new` of the source's markers, one per unknown element in
/// order; they place those elements (a hint of another length is ignored).
pub(super) fn update_inline_hinted(
    txn: &mut TransactionMut<'_>,
    owners: &Owners,
    (el, inner): (&XmlElementRef, Budget),
    (kind, depth): (&str, usize),
    (new, hint): (&[Node], Option<&[usize]>),
) {
    let offsets = txn.doc().offset_kind();
    let segs = read_segs(&*txn, (owners, inner), el, (kind, depth + 1), Some(offsets));
    let olds: Vec<Vec<Piece<'_>>> = segs.iter().map(|s| pieces(&s.read)).collect();
    let old_all: Vec<Piece<'_>> = olds.iter().flatten().copied().collect();
    let new_all = pieces(new);
    let Some(cut) = Cut::of(&old_all, &new_all) else {
        return;
    };
    let placed = placements(&segs, &olds, &new_all, cut, &marked(&segs, kind, hint));
    for w in windows(&placed, &olds, segs.len(), cut).iter().rev() {
        let old_segs: Vec<(&Seg, &[Piece<'_>])> = (w.ys..w.ye)
            .filter_map(|i| Some((segs.get(i)?, olds.get(i)?.as_slice())))
            .collect();
        update_window(txn, el, w.ys, &old_segs, &slice(&new_all, w.na, w.nb));
    }
}

/// Per child, the hinted offset of each unknown element (the ones a source marks), when `hint` has one per element.
fn marked(segs: &[Seg], kind: &str, hint: Option<&[usize]>) -> Vec<Option<usize>> {
    let code = schema().node(kind).is_some_and(|(_, s)| s.code);
    let is_marked = |s: &Seg| !code && s.kind == Kind::Opaque && is_unknown(&s.y);
    let mut offsets = hint
        .filter(|h| h.len() == segs.iter().filter(|s| is_marked(s)).count())
        .map(|h| h.iter());
    segs.iter()
        .map(|s| {
            if is_marked(s) {
                offsets.as_mut().and_then(|o| o.next().copied())
            } else {
                None
            }
        })
        .collect()
}

/// An inline child of a textblock the reader did not read as itself, and what writing `new` keeps of it.
pub(super) struct UnreadKid {
    /// An element of a node type the schema does not know (it reads as nothing).
    pub unknown: bool,
    /// What it reads as: `@Ana` for a mention without an id or an email, empty for an unknown element.
    pub text: String,
    /// The new content still holds `text` where the write puts the element (always true for empty text).
    pub kept: bool,
    /// An element reading as nothing that no hint placed and the edit touches: its side of the edit is a guess.
    pub ambiguous: bool,
}

/// The unread inline children of `el` (a `kind` at `depth`, read from `inner`) as `update_inline_hinted` would place
/// them for `new`. Read-only; works on any transaction (text runs are told apart in either offset unit).
pub(super) fn unread_kids<T: ReadTxn>(
    txn: &T,
    owners: &Owners,
    (el, inner): (&XmlElementRef, Budget),
    (kind, depth): (&str, usize),
    (new, hint): (&[Node], Option<&[usize]>),
) -> Vec<UnreadKid> {
    let segs = read_segs(txn, (owners, inner), el, (kind, depth + 1), None);
    if !segs.iter().any(|s| s.unread) {
        return Vec::new();
    }
    let olds: Vec<Vec<Piece<'_>>> = segs.iter().map(|s| pieces(&s.read)).collect();
    let old_all: Vec<Piece<'_>> = olds.iter().flatten().copied().collect();
    let new_all = pieces(new);
    let fates: Vec<(bool, bool)> = match Cut::of(&old_all, &new_all) {
        Some(cut) => {
            let placed = placements(&segs, &olds, &new_all, cut, &marked(&segs, kind, hint));
            placed
                .iter()
                .map(|p| (p.found, p.touched && !p.hinted))
                .collect()
        }
        None => vec![(true, false); segs.len()],
    };
    let opaque = segs
        .iter()
        .zip(&olds)
        .filter(|(s, _)| s.kind == Kind::Opaque);
    opaque
        .zip(fates)
        .filter(|((s, _), _)| s.unread)
        .map(|((s, old), fate)| unread_kid(s, old, fate))
        .collect()
}

fn unread_kid(s: &Seg, old: &[Piece<'_>], (kept, guessed): (bool, bool)) -> UnreadKid {
    let text = plain(old);
    let ambiguous = guessed && text.is_empty();
    UnreadKid {
        unknown: is_unknown(&s.y),
        text,
        kept,
        ambiguous,
    }
}

fn is_unknown(y: &XmlOut) -> bool {
    matches!(y, XmlOut::Element(e) if schema().node(e.tag()).is_none())
}

fn plain(ps: &[Piece<'_>]) -> String {
    ps.iter()
        .filter_map(|p| {
            if let Piece::Text(t, _) = p {
                Some(*t)
            } else {
                None
            }
        })
        .collect()
}

/// Reads each Yjs child of a textblock on its own (inline content fits node by node, so this is the read).
fn read_segs<T: ReadTxn>(
    txn: &T,
    (owners, inner): (&Owners, Budget),
    el: &XmlElementRef,
    (kind, depth): (&str, usize),
    offsets: Option<OffsetKind>,
) -> Vec<Seg> {
    let code = schema().node(kind).is_some_and(|(_, s)| s.code);
    let mut reader = Reader::new(txn, owners, inner);
    let mut out = Vec::new();
    for (y, raw) in reader.kids(el, depth) {
        let (kind, read, unread) = match raw {
            RawKid::Text(nodes) => {
                let read = repair_children_raw(kind, nodes, depth);
                let exact = matches!(&y, XmlOut::Text(t) if exact(t.len(txn), &pieces(&read), offsets))
                    && bare(txn, &y);
                (if exact { Kind::Text } else { Kind::Opaque }, read, false)
            }
            RawKid::Element(n, _) => {
                let tag = n.kind.clone();
                let read = repair_children_at(kind, vec![n], depth);
                let atom = !code && is_atom(&read, &tag) && bare(txn, &y);
                (if atom { Kind::Atom } else { Kind::Opaque }, read, !atom)
            }
            RawKid::Skip => (Kind::Opaque, Vec::new(), true),
        };
        out.push(Seg {
            y,
            kind,
            read,
            unread,
        });
    }
    out
}

/// A text run of `len` units reads exactly as `ps`; without a known unit, in either one (a run holding anything
/// but strings, such as an embed, is longer than its read in both).
fn exact(len: u32, ps: &[Piece<'_>], offsets: Option<OffsetKind>) -> bool {
    match offsets {
        Some(kind) => len == offset_len(kind, ps),
        None => {
            len == offset_len(OffsetKind::Bytes, ps) || len == offset_len(OffsetKind::Utf16, ps)
        }
    }
}

fn is_atom(read: &[Node], tag: &str) -> bool {
    let inline = schema().node(tag).is_some_and(|(_, s)| s.inline);
    matches!(read, [n] if n.kind == tag && inline && !n.is_text())
}

/// A window's children as segments: one text run per `XmlText`, one atom per element.
#[derive(Clone)]
enum NewSeg<'a> {
    Text(Vec<Piece<'a>>),
    Atom(&'a Node),
}

fn group<'a>(ps: &[Piece<'a>]) -> Vec<NewSeg<'a>> {
    let mut out: Vec<NewSeg<'a>> = Vec::new();
    for p in ps {
        match (p, out.last_mut()) {
            (Piece::Text(..), Some(NewSeg::Text(run))) => run.push(*p),
            (Piece::Text(..), _) => out.push(NewSeg::Text(vec![*p])),
            (Piece::Atom(n), _) => out.push(NewSeg::Atom(n)),
        }
    }
    out
}

fn equal(old: &(&Seg, &[Piece<'_>]), new: &NewSeg<'_>) -> bool {
    match (old.0.kind, new) {
        (Kind::Text, NewSeg::Text(run)) => same_units(old.1, run),
        (Kind::Atom, NewSeg::Atom(n)) => old.0.read.first() == Some(*n),
        _ => false,
    }
}

/// Equal leading and trailing segments stay; a middle of the same shape is edited in place, any other middle is
/// replaced (only readable text runs and atoms: a window never holds an opaque child).
fn update_window(
    txn: &mut TransactionMut<'_>,
    el: &XmlElementRef,
    ys: usize,
    old: &[(&Seg, &[Piece<'_>])],
    new: &[Piece<'_>],
) {
    let ns = group(new);
    let pre = old.iter().zip(&ns).take_while(|(o, n)| equal(o, n)).count();
    let max = old.len().min(ns.len()) - pre;
    let suf = old
        .iter()
        .rev()
        .zip(ns.iter().rev())
        .take(max)
        .take_while(|(o, n)| equal(o, n))
        .count();
    let (om, nm) = (
        old.get(pre..old.len() - suf).unwrap_or_default(),
        ns.get(pre..ns.len() - suf).unwrap_or_default(),
    );
    if same_shape(om, nm) {
        om.iter().zip(nm).for_each(|(o, n)| edit_seg(txn, o, n));
        return;
    }
    let at = u32::try_from(ys + pre).unwrap_or(u32::MAX);
    if !om.is_empty() {
        el.remove_range(txn, at, u32::try_from(om.len()).unwrap_or(u32::MAX));
    }
    for seg in nm.iter().rev() {
        match seg {
            NewSeg::Text(run) => insert_pieces(txn, el, at, run),
            NewSeg::Atom(n) => {
                insert_node(txn, el, at, n);
            }
        }
    }
}

fn same_shape(om: &[(&Seg, &[Piece<'_>])], nm: &[NewSeg<'_>]) -> bool {
    om.len() == nm.len()
        && om.iter().zip(nm).all(|(o, n)| match (o.0.kind, n) {
            (Kind::Text, NewSeg::Text(_)) => true,
            (Kind::Atom, NewSeg::Atom(x)) => o.0.read.first().is_some_and(|a| a.kind == x.kind),
            _ => false,
        })
}

fn edit_seg(txn: &mut TransactionMut<'_>, old: &(&Seg, &[Piece<'_>]), new: &NewSeg<'_>) {
    match (&old.0.y, new) {
        (XmlOut::Text(xt), NewSeg::Text(run)) => splice(txn, xt, old.1, run),
        (XmlOut::Element(e), NewSeg::Atom(n)) => {
            let Some(o) = old.0.read.first() else { return };
            for (k, v) in n.attrs.iter().filter(|(k, v)| o.attrs.get(*k) != Some(*v)) {
                set_attr(txn, e, k, v);
            }
        }
        _ => {}
    }
}

/// Replaces only the differing middle of one `XmlText`, keeping the marks of every other character.
fn splice(txn: &mut TransactionMut<'_>, xt: &XmlTextRef, old: &[Piece<'_>], new: &[Piece<'_>]) {
    let (ot, nt) = (total(old), total(new));
    let p = common_prefix(old, new);
    let s = common_suffix(old, new, ot.min(nt) - p);
    let kind = txn.doc().offset_kind();
    let start = offset_len(kind, &slice(old, 0, p));
    let removed = offset_len(kind, &slice(old, p, ot - s));
    if removed > 0 {
        xt.remove_range(txn, start, removed);
    }
    let mut at = start;
    for piece in slice(new, p, nt - s) {
        if let Piece::Text(text, marks) = piece {
            xt.insert_with_attributes(txn, at, text, mark_attrs(marks));
            at += offset_len(kind, &[piece]);
        }
    }
}

fn insert_pieces(txn: &mut TransactionMut<'_>, el: &XmlElementRef, at: u32, run: &[Piece<'_>]) {
    let xt = el.insert(txn, at.min(el.len(txn)), XmlTextPrelim::new(""));
    for piece in run {
        if let Piece::Text(text, marks) = piece {
            let end = xt.len(txn);
            xt.insert_with_attributes(txn, end, text, mark_attrs(marks));
        }
    }
}
