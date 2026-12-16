// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Inline content as a stream of units (a character with its marks, or one inline atom), compared and sliced by
//! byte offsets: no per-character allocation, so a multi-megabyte paragraph costs a few copies of its text.
use crate::model::{Mark, Node};
use std::iter;
use yrs::OffsetKind;

/// A run of text with one set of marks, or an inline atom.
#[derive(Clone, Copy, Debug)]
pub(super) enum Piece<'a> {
    Text(&'a str, &'a [Mark]),
    Atom(&'a Node),
}

impl Piece<'_> {
    pub(super) fn units(&self) -> usize {
        match self {
            Piece::Text(s, _) => s.chars().count(),
            Piece::Atom(_) => 1,
        }
    }
}

/// The nodes of an inline content as pieces (empty text skipped).
pub(super) fn pieces(nodes: &[Node]) -> Vec<Piece<'_>> {
    nodes
        .iter()
        .filter_map(|n| match &n.text {
            Some(t) if n.is_text() => (!t.is_empty()).then_some(Piece::Text(t, &n.marks)),
            _ => Some(Piece::Atom(n)),
        })
        .collect()
}

pub(super) fn total(ps: &[Piece<'_>]) -> usize {
    ps.iter().map(Piece::units).sum()
}

/// Units of the longest common prefix.
#[expect(
    clippy::many_single_char_names,
    reason = "single letters follow the arithmetic notation of the algorithm"
)]
pub(super) fn common_prefix(a: &[Piece<'_>], b: &[Piece<'_>]) -> usize {
    let (mut i, mut j, mut oa, mut ob, mut units) = (0, 0, 0, 0, 0);
    while let (Some(pa), Some(pb)) = (a.get(i), b.get(j)) {
        match (pa, pb) {
            (Piece::Text(sa, ma), Piece::Text(sb, mb)) if ma == mb => {
                let (ra, rb) = (
                    sa.get(oa..).unwrap_or_default(),
                    sb.get(ob..).unwrap_or_default(),
                );
                let n = prefix_bytes(ra, rb);
                units += ra.get(..n).unwrap_or_default().chars().count();
                (oa, ob) = (oa + n, ob + n);
                if oa < sa.len() && ob < sb.len() {
                    break;
                }
            }
            (Piece::Atom(x), Piece::Atom(y)) if x == y => (oa, ob, units) = (1, 1, units + 1),
            _ => break,
        }
        (i, oa) = if oa >= len(pa) { (i + 1, 0) } else { (i, oa) };
        (j, ob) = if ob >= len(pb) { (j + 1, 0) } else { (j, ob) };
    }
    units
}

/// Units of the longest common suffix, at most `max`.
#[expect(
    clippy::many_single_char_names,
    reason = "single letters follow the arithmetic notation of the algorithm"
)]
pub(super) fn common_suffix(a: &[Piece<'_>], b: &[Piece<'_>], max: usize) -> usize {
    let (mut i, mut j) = (a.len(), b.len());
    let (mut ea, mut eb, mut units) = (end(a, i), end(b, j), 0);
    while units < max && i > 0 && j > 0 {
        let (Some(pa), Some(pb)) = (a.get(i - 1), b.get(j - 1)) else {
            break;
        };
        let Some((na, nb, u)) = suffix_step(pa, pb, (ea, eb), max - units) else {
            break;
        };
        (ea, eb, units) = (ea - na, eb - nb, units + u);
        if ea > 0 && eb > 0 {
            break;
        }
        (i, ea) = back(a, i, ea);
        (j, eb) = back(b, j, eb);
    }
    units
}

/// The common suffix of two pieces ending at bytes `ea`/`eb`: bytes taken from each and units; `None` if none.
fn suffix_step(
    pa: &Piece<'_>,
    pb: &Piece<'_>,
    (ea, eb): (usize, usize),
    left: usize,
) -> Option<(usize, usize, usize)> {
    match (pa, pb) {
        (Piece::Text(sa, ma), Piece::Text(sb, mb)) if ma == mb => {
            let ra = sa.get(..ea).unwrap_or_default();
            let n = suffix_bytes(ra, sb.get(..eb).unwrap_or_default(), left);
            Some((
                n,
                n,
                ra.get(ra.len() - n..).unwrap_or_default().chars().count(),
            ))
        }
        (Piece::Atom(x), Piece::Atom(y)) if x == y => Some((ea, eb, 1)),
        _ => None,
    }
}

/// Steps to the previous piece once piece `i - 1` is used up.
fn back(ps: &[Piece<'_>], i: usize, e: usize) -> (usize, usize) {
    if e == 0 {
        (i - 1, end(ps, i - 1))
    } else {
        (i, e)
    }
}

fn len(p: &Piece<'_>) -> usize {
    match p {
        Piece::Text(s, _) => s.len(),
        Piece::Atom(_) => 1,
    }
}

fn end(ps: &[Piece<'_>], i: usize) -> usize {
    i.checked_sub(1).and_then(|k| ps.get(k)).map_or(0, len)
}

/// Common byte prefix, backed off to a character boundary.
fn prefix_bytes(a: &str, b: &str) -> usize {
    let mut n = a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count();
    while !a.is_char_boundary(n) {
        n -= 1;
    }
    n
}

/// Common byte suffix of at most `max_chars` characters, on a character boundary.
fn suffix_bytes(a: &str, b: &str, max_chars: usize) -> usize {
    let n = a
        .bytes()
        .rev()
        .zip(b.bytes().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let mut start = a.len() - n;
    while !a.is_char_boundary(start) {
        start += 1;
    }
    let tail = a.get(start..).unwrap_or_default();
    let skip = tail.chars().count().saturating_sub(max_chars);
    let cut = tail
        .char_indices()
        .nth(skip)
        .map_or(tail.len(), |(at, _)| at);
    tail.len() - cut
}

/// The pieces covering units `[from, to)`.
pub(super) fn slice<'a>(ps: &[Piece<'a>], from: usize, to: usize) -> Vec<Piece<'a>> {
    let mut out = Vec::new();
    let mut at = 0;
    for p in ps {
        let n = p.units();
        let (lo, hi) = (from.max(at), to.min(at + n));
        if lo < hi {
            out.push(sub(p, lo - at, hi - at));
        }
        at += n;
        if at >= to {
            break;
        }
    }
    out
}

fn sub<'a>(p: &Piece<'a>, lo: usize, hi: usize) -> Piece<'a> {
    match p {
        Piece::Text(s, m) => Piece::Text(char_range(s, lo, hi), m),
        Piece::Atom(n) => Piece::Atom(n),
    }
}

/// `s` from character `lo` to character `hi`.
pub(super) fn char_range(s: &str, lo: usize, hi: usize) -> &str {
    let mut idx = s.char_indices().map(|(i, _)| i).chain(iter::once(s.len()));
    let a = idx.nth(lo).unwrap_or(s.len());
    let b = if hi > lo {
        idx.nth(hi - lo - 1).unwrap_or(s.len())
    } else {
        a
    };
    s.get(a..b).unwrap_or_default()
}

/// Where `needle` (text pieces) occurs in `hay` within units `[from, to)`, as a unit offset.
pub(super) fn find(
    hay: &[Piece<'_>],
    needle: &[Piece<'_>],
    from: usize,
    to: usize,
) -> Option<usize> {
    let want = total(needle);
    if want == 0 {
        return Some(from);
    }
    let window = slice(hay, from, to);
    let flat: String = window
        .iter()
        .map(|p| {
            if let Piece::Text(s, _) = p {
                *s
            } else {
                "\u{FFFC}"
            }
        })
        .collect();
    let text: String = needle
        .iter()
        .map(|p| {
            if let Piece::Text(s, _) = p {
                *s
            } else {
                "\u{FFFC}"
            }
        })
        .collect();
    let mut start = 0;
    while let Some(hit) = flat.get(start..).and_then(|rest| rest.find(&text)) {
        let at = from + flat.get(..start + hit).unwrap_or_default().chars().count();
        if same_units(&slice(hay, at, at + want), needle) {
            return Some(at);
        }
        start += hit
            + flat
                .get(start + hit..)
                .unwrap_or_default()
                .chars()
                .next()
                .map_or(1, char::len_utf8);
    }
    None
}

/// True when two piece lists hold the same units.
pub(super) fn same_units(a: &[Piece<'_>], b: &[Piece<'_>]) -> bool {
    let (ta, tb) = (total(a), total(b));
    ta == tb && common_prefix(a, b) == ta
}

/// Length of `ps` in the document's offset unit (yrs defaults to bytes; Yjs-compatible docs use UTF-16).
pub(super) fn offset_len(kind: OffsetKind, ps: &[Piece<'_>]) -> u32 {
    let n: usize = ps
        .iter()
        .map(|p| match (p, kind) {
            (Piece::Text(s, _), OffsetKind::Bytes) => s.len(),
            (Piece::Text(s, _), OffsetKind::Utf16) => s.encode_utf16().count(),
            (Piece::Atom(_), _) => 1,
        })
        .sum();
    u32::try_from(n).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Node {
        Node::text(s, Vec::new())
    }

    #[test]
    fn prefix_suffix_and_slices_work_on_characters() {
        let a = [t("héllo wörld")];
        let b = [t("héllo"), t(" big wörld")];
        let (pa, pb) = (pieces(&a), pieces(&b));
        assert_eq!(common_prefix(&pa, &pb), 6);
        assert_eq!(common_suffix(&pa, &pb, 5), 5);
        assert_eq!(common_suffix(&pa, &pb, 3), 3);
        assert_eq!(char_range("héllo", 1, 3), "él");
        let s: Vec<&str> = slice(&pb, 3, 8)
            .iter()
            .filter_map(|p| {
                if let Piece::Text(s, _) = p {
                    Some(*s)
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(s, ["lo", " bi"]);
        assert_eq!(find(&pb, &pieces(&[t("wö")]), 0, 16), Some(10));
        assert_eq!(find(&pb, &pieces(&[t("zz")]), 0, 16), None);
    }
}
