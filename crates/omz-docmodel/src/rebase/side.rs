// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! One side's changes against the base, per node: its own content, its place among its siblings (a longest
//! increasing subsequence keeps the most nodes in place, like `write_y`), and whether anything below changed.
use super::tree::{ROOT, Tree, own_eq};
use crate::yjs::longest_increasing;

pub(super) struct Side<'a> {
    pub t: Tree<'a>,
    /// The base node with the same id.
    pub base: Vec<Option<usize>>,
    /// Own content (kind and attrs; a leaf's whole content) differs from the base, or there is no base node.
    pub own: Vec<bool>,
    /// In the base too, but under another parent or out of order among the siblings both keep.
    pub moved: Vec<bool>,
    /// The subtree differs from the base's.
    pub dirty: Vec<bool>,
}

impl<'a> Side<'a> {
    #[expect(
        clippy::many_single_char_names,
        reason = "single letters follow the arithmetic notation of the algorithm"
    )]
    pub(super) fn new(t: Tree<'a>, b: &Tree<'a>) -> Side<'a> {
        let n = t.nodes.len();
        let base: Vec<Option<usize>> = (0..n)
            .map(|i| {
                if i == ROOT {
                    Some(ROOT)
                } else {
                    b.id(t.id_of(i))
                }
            })
            .collect();
        let own = (0..n)
            .map(|i| own_changed(&t, b, i, base.get(i).copied().flatten()))
            .collect();
        let mut s = Side {
            t,
            base,
            own,
            moved: vec![false; n],
            dirty: vec![false; n],
        };
        for p in 0..n {
            s.mark_moves(b, p);
        }
        for i in (0..n).rev() {
            let d = s.subtree_changed(b, i);
            if let Some(slot) = s.dirty.get_mut(i) {
                *slot = d;
            }
        }
        s
    }

    pub(super) fn base_of(&self, i: usize) -> Option<usize> {
        self.base.get(i).copied().flatten()
    }

    pub(super) fn own_at(&self, i: usize) -> bool {
        self.own.get(i).copied().unwrap_or(true)
    }

    pub(super) fn moved_at(&self, i: usize) -> bool {
        self.moved.get(i).copied().unwrap_or(false)
    }

    pub(super) fn dirty_at(&self, i: usize) -> bool {
        self.dirty.get(i).copied().unwrap_or(true)
    }

    /// The node is in the base and this side did not move it.
    pub(super) fn stays(&self, i: usize) -> bool {
        self.base_of(i).is_some() && !self.moved_at(i)
    }

    /// Children of `p` that also were children of its base node keep their place when on the longest run in
    /// base order; the others (from elsewhere, or reordered) are moved.
    fn mark_moves(&mut self, b: &Tree<'_>, p: usize) {
        let pb = self.base_of(p);
        let kids = self.t.kids(p).to_vec();
        let mut pairs = Vec::new();
        for (k, &kid) in kids.iter().enumerate() {
            let kb = self
                .base_of(kid)
                .and_then(|x| b.get(x))
                .filter(|e| e.parent.is_some() && e.parent == pb);
            if let Some(e) = kb {
                pairs.push((k, e.pos));
            }
        }
        let mut keep = vec![false; kids.len()];
        for (k, _) in longest_increasing(&pairs) {
            keep.get_mut(k).into_iter().for_each(|s| *s = true);
        }
        for (k, &kid) in kids.iter().enumerate() {
            let moved = self.base_of(kid).is_some() && !keep.get(k).copied().unwrap_or(false);
            self.moved.get_mut(kid).into_iter().for_each(|s| *s = moved);
        }
    }

    fn subtree_changed(&self, b: &Tree<'_>, i: usize) -> bool {
        let Some(bi) = self.base_of(i) else {
            return true;
        };
        self.own_at(i)
            || !self.t.kid_ids(i).eq(b.kid_ids(bi))
            || self.t.kids(i).iter().any(|&k| self.dirty_at(k))
    }
}

fn own_changed(t: &Tree<'_>, b: &Tree<'_>, i: usize, base: Option<usize>) -> bool {
    match (t.get(i), base.and_then(|x| b.get(x))) {
        (Some(e), Some(be)) => !own_eq(e, be),
        _ => true,
    }
}
