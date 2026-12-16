//! Anchors when holders are at stake: the heaviest run of pairs in order, a holder outweighing every other block,
//! so readable siblings are recreated around a holder rather than the holder reduced.
use super::Cx;
use super::keep::holds;
use crate::yjs::kids::Kids;
use std::cmp::Reverse;
use yrs::ReadTxn;

/// (old child, new index) pairs.
type Pairs<'a> = &'a [(usize, usize)];

/// The anchors among the equal pairs `exact` and the `displaced` holder pairs (old child, new index).
pub(super) fn heaviest<T: ReadTxn>(
    txn: &T,
    cx: &mut Cx<'_>,
    kids: &Kids,
    (exact, displaced): (Pairs<'_>, Pairs<'_>),
    depth: usize,
) -> Vec<(usize, usize)> {
    let heavy = u64::try_from(kids.kids.len())
        .unwrap_or(u64::MAX / 4)
        .saturating_add(1);
    let mut weighted: Vec<(usize, usize, u64)> =
        displaced.iter().map(|&(k, j)| (k, j, heavy)).collect();
    for &(k, j) in exact.iter().filter(|p| !displaced.contains(p)) {
        let w = if holds(txn, cx, kids, (k, depth)) {
            heavy
        } else {
            1
        };
        weighted.push((k, j, w));
    }
    heaviest_increasing(&mut weighted)
}

/// The subsequence strictly increasing in both coordinates with the largest total weight (Fenwick tree of best
/// prefixes over the second coordinate: O(n log n)).
fn heaviest_increasing(pairs: &mut [(usize, usize, u64)]) -> Vec<(usize, usize)> {
    pairs.sort_by_key(|&(k, j, _)| (k, Reverse(j)));
    let width = pairs.iter().map(|p| p.1 + 1).max().unwrap_or(0);
    let mut tree: Vec<(u64, Option<usize>)> = vec![(0, None); width + 1];
    let mut prev: Vec<Option<usize>> = Vec::with_capacity(pairs.len());
    let mut best: (u64, Option<usize>) = (0, None);
    for (i, &(_, j, w)) in pairs.iter().enumerate() {
        let (score, before) = prefix_max(&tree, j);
        prev.push(before);
        let here = (score.saturating_add(w), Some(i));
        raise(&mut tree, j + 1, here);
        if here.0 > best.0 {
            best = here;
        }
    }
    let mut out = Vec::new();
    let mut cur = best.1;
    while let Some(i) = cur {
        out.extend(pairs.get(i).map(|&(k, j, _)| (k, j)));
        cur = prev.get(i).copied().flatten();
    }
    out.reverse();
    out
}

/// The best entry among positions `1..=n` (second coordinates below `n`).
fn prefix_max(tree: &[(u64, Option<usize>)], mut n: usize) -> (u64, Option<usize>) {
    let mut best = (0, None);
    while n > 0 {
        if let Some(&e) = tree.get(n).filter(|e| e.0 > best.0) {
            best = e;
        }
        n &= n - 1;
    }
    best
}

fn raise(tree: &mut [(u64, Option<usize>)], mut n: usize, v: (u64, Option<usize>)) {
    while let Some(e) = tree.get_mut(n) {
        if v.0 > e.0 {
            *e = v;
        }
        n += n.isolate_lowest_one();
    }
}

#[cfg(test)]
mod tests {
    use super::heaviest_increasing;

    #[test]
    fn a_heavy_pair_beats_a_longer_run() {
        let mut p = [(0, 2, 1), (1, 0, 9), (2, 1, 1), (3, 3, 1)];
        assert_eq!(heaviest_increasing(&mut p), vec![(1, 0), (2, 1), (3, 3)]);
        let mut q = [(0, 3, 9), (1, 0, 1), (2, 1, 1), (3, 2, 1)];
        assert_eq!(heaviest_increasing(&mut q), vec![(0, 3)]);
        let mut same_k = [(0, 0, 1), (0, 1, 1)];
        assert_eq!(heaviest_increasing(&mut same_k).len(), 1);
        assert_eq!(heaviest_increasing(&mut []), Vec::<(usize, usize)>::new());
    }
}
