// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Where each opaque child of a textblock goes in the new inline content, and the editable windows between them.
//! The write (`update_inline`) and the pre-write check (`unread_kids`) both place through here, so they agree.
use super::{Kind, Seg};
use crate::yjs::units::{Piece, common_prefix, common_suffix, find, same_units, slice, total};

/// The common prefix `p` and suffix `s` (units) of old (`ot` units) and new (`nt` units) content, prefix first;
/// `alt` is the changed old window `[a, b)` when the suffix is taken first (the other alignment).
#[derive(Clone, Copy)]
pub(super) struct Cut {
    pub p: usize,
    pub s: usize,
    pub ot: usize,
    pub nt: usize,
    pub alt: (usize, usize),
}

impl Cut {
    /// The cut of two contents; `None` when they hold the same units.
    pub(super) fn of(old_all: &[Piece<'_>], new_all: &[Piece<'_>]) -> Option<Cut> {
        let (ot, nt) = (total(old_all), total(new_all));
        let p = common_prefix(old_all, new_all);
        if p == ot && p == nt {
            return None;
        }
        let full = common_suffix(old_all, new_all, ot.min(nt));
        let s = full.min(ot.min(nt) - p);
        let alt = (p.min(ot.min(nt) - full), ot - full);
        Some(Cut { p, s, ot, nt, alt })
    }

    /// True when the change lies wholly after or wholly before old units `[start, end)` in both alignments, so
    /// the content there keeps the context on its other side. A pure insertion at it is on neither side.
    fn one_sided(&self, (start, end): (usize, usize)) -> bool {
        let windows = [(self.p, self.ot - self.s), self.alt];
        let after = |&(a, b): &(usize, usize)| a > end || (a == end && a < b);
        let before = |&(a, b): &(usize, usize)| b < start || (b == start && a < b);
        windows.iter().all(after) || windows.iter().all(before)
    }
}

/// One opaque child: its index, where it starts in the new content (units), whether its read text (`@Ana`) is
/// still there, whether a hint placed it, and `touched`: the edit is not wholly on one side of it (`one_sided`).
pub(super) struct Placed {
    pub i: usize,
    pub start: usize,
    pub found: bool,
    pub hinted: bool,
    pub touched: bool,
}

/// Editable children `[ys, ye)` between opaque ones, and the new units `[na, nb)` that replace them.
pub(super) struct Window {
    pub ys: usize,
    pub ye: usize,
    pub na: usize,
    pub nb: usize,
}

/// Places every opaque child in the new content: at its hinted offset (`hints`, per child), else the same place when
/// in the common prefix or suffix, else where its text occurs next (reading as nothing: where the edit starts).
pub(super) fn placements(
    segs: &[Seg],
    olds: &[Vec<Piece<'_>>],
    new_all: &[Piece<'_>],
    cut: Cut,
    hints: &[Option<usize>],
) -> Vec<Placed> {
    let mut out = Vec::new();
    let (mut na, mut at) = (0, 0);
    for (i, (seg, old)) in segs.iter().zip(olds).enumerate() {
        let n = total(old);
        if seg.kind == Kind::Opaque {
            let hinted = hints
                .get(i)
                .copied()
                .flatten()
                .map(|h| h.clamp(na, cut.nt.max(na)));
            let start = hinted.unwrap_or_else(|| place(old, (at, at + n), new_all, cut, na));
            let found = found(old, new_all, start);
            na = if found { start + n } else { start };
            let touched = !cut.one_sided((at, at + n));
            out.push(Placed {
                i,
                start,
                found,
                hinted: hinted.is_some(),
                touched,
            });
        }
        at += n;
    }
    out
}

/// The windows between placed opaque children (`count` children in all).
pub(super) fn windows(
    placed: &[Placed],
    olds: &[Vec<Piece<'_>>],
    count: usize,
    cut: Cut,
) -> Vec<Window> {
    let mut out = Vec::with_capacity(placed.len() + 1);
    let (mut ys, mut na) = (0, 0);
    for p in placed {
        out.push(Window {
            ys,
            ye: p.i,
            na,
            nb: p.start,
        });
        let n = if p.found {
            olds.get(p.i).map_or(0, |o| total(o))
        } else {
            0
        };
        (ys, na) = (p.i + 1, p.start + n);
    }
    out.push(Window {
        ys,
        ye: count,
        na,
        nb: cut.nt,
    });
    out
}

/// Where an opaque child with old units `[a, b)` starts in the new content, at or after `lo`.
fn place(
    old: &[Piece<'_>],
    (a, b): (usize, usize),
    new_all: &[Piece<'_>],
    cut: Cut,
    lo: usize,
) -> usize {
    if b <= cut.p {
        return a.max(lo);
    }
    if a >= cut.ot - cut.s {
        return (a + cut.nt - cut.ot).max(lo);
    }
    let lo = lo.max(cut.p);
    find(new_all, old, lo, cut.nt - cut.s).unwrap_or(lo)
}

fn found(old: &[Piece<'_>], new_all: &[Piece<'_>], start: usize) -> bool {
    same_units(&slice(new_all, start, start + total(old)), old)
}
