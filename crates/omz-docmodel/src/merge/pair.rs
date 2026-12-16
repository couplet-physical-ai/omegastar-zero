// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Which current node a new node continues: the one its block id names, if the format writes that id (anywhere in
//! the page), else, for nodes whose ids the format cannot carry, the node at the same position of an aligned parent.
use super::index::{Index, blocks};
use crate::model::Node;

pub(super) struct Pairing<'i, 'a> {
    pub ix: &'i Index<'a>,
}

impl<'i, 'a> Pairing<'i, 'a> {
    pub(super) fn new(ix: &'i Index<'a>) -> Pairing<'i, 'a> {
        Pairing { ix }
    }

    /// The current node `n` names by a block id the format writes (an unwritten id can only be pasted).
    fn by_id(&self, n: &Node) -> Option<usize> {
        n.block_id()
            .and_then(|id| self.ix.id(id))
            .filter(|&c| self.ix.visible(c))
    }

    /// For each block child of `n` (which continues `paired`), the current node it continues.
    pub(super) fn pairs(&self, n: &Node, paired: Option<usize>) -> Vec<Option<usize>> {
        let slots = paired
            .filter(|&p| self.ix.aligned(p, n))
            .map_or_default(|p| self.ix.children(p));
        blocks(n)
            .enumerate()
            .map(|(k, ch)| self.by_id(ch).or_else(|| self.slot(ch, slots.get(k))))
            .collect()
    }

    /// A node whose id the format writes is only continued by a node carrying that id.
    fn slot(&self, ch: &Node, slot: Option<&usize>) -> Option<usize> {
        let c = *slot?;
        let e = self.ix.get(c)?;
        let unwritten = e.node.block_id().is_none() || !self.ix.visible(c);
        (e.node.kind == ch.kind && unwritten).then_some(c)
    }

    /// How far the `k`-th child (pairings `pairs`, parent paired with `parent`) is from its current node's place:
    /// 2 minus the neighbours continuing that node's neighbours (an only child staying one: 0; another parent: 2).
    pub(super) fn misplaced(
        &self,
        pairs: &[Option<usize>],
        k: usize,
        parent: Option<usize>,
    ) -> usize {
        let Some(e) = pairs.get(k).copied().flatten().and_then(|c| self.ix.get(c)) else {
            return 2;
        };
        if e.parent != parent {
            return 2;
        }
        if e.prev.is_none() && e.next.is_none() {
            return usize::from(pairs.len() != 1);
        }
        let at = |i: Option<usize>| i.and_then(|i| pairs.get(i).copied().flatten());
        let before = e.prev.is_some() && e.prev == at(k.checked_sub(1));
        let after = e.next.is_some() && e.next == at(Some(k + 1));
        2 - usize::from(before) - usize::from(after)
    }
}
