// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Two passes over the new tree's block-level nodes in pre-order: `plan` records and grants claims (order in
//! `Claim`), `Build` assembles the result from the grants (rules in `rules.md`).
use super::edited;
use super::index::{blocks, is_block, size};
use super::pair::Pairing;
use crate::model::Node;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Sorts in grant order: outermost, most in place, untouched, first in the document.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Claim {
    depth: usize,
    misplaced: usize,
    edited: bool,
    ni: usize,
    c: usize,
}

pub(super) struct Plan {
    /// New node → current subtree copied in its place.
    keeps: HashMap<usize, usize>,
    /// New node → current node it continues (takes its id).
    conts: HashMap<usize, usize>,
    /// Untouched new nodes whose claim lost: their subtrees were not planned.
    lost: HashSet<usize>,
    used: Vec<bool>,
}

pub(super) fn plan(p: &Pairing<'_, '_>, new: &Node) -> Plan {
    let mut w = Walk {
        p,
        count: 0,
        claims: Vec::new(),
    };
    w.node(new, Some(0), 0);
    w.claims.sort_unstable();
    let mut plan = Plan {
        keeps: HashMap::new(),
        conts: HashMap::new(),
        lost: HashSet::new(),
        used: Vec::new(),
    };
    plan.used = vec![false; p.ix.len()];
    for cl in w.claims {
        plan.grant(p, cl);
    }
    plan
}

impl Plan {
    fn grant(&mut self, p: &Pairing<'_, '_>, cl: Claim) {
        if self.used.get(cl.c) != Some(&false) {
            if !cl.edited {
                self.lost.insert(cl.ni);
            }
            return;
        }
        if cl.edited {
            self.used.get_mut(cl.c).into_iter().for_each(|u| *u = true);
            self.conts.insert(cl.ni, cl.c);
            return;
        }
        let end = p.ix.get(cl.c).map_or(cl.c + 1, |e| e.end);
        self.used
            .get_mut(cl.c..end)
            .into_iter()
            .for_each(|s| s.fill(true));
        self.keeps.insert(cl.ni, cl.c);
    }
}

struct Walk<'w, 'i, 'a> {
    p: &'w Pairing<'i, 'a>,
    count: usize,
    claims: Vec<Claim>,
}

impl Walk<'_, '_, '_> {
    fn node(&mut self, n: &Node, paired: Option<usize>, misplaced: usize) {
        let ni = self.count;
        self.count += 1;
        if let Some(c) = paired {
            let edited = !self.p.ix.untouched(c, n);
            let depth = self.p.ix.get(c).map_or(0, |e| e.depth);
            self.claims.push(Claim {
                depth,
                misplaced,
                edited,
                ni,
                c,
            });
            if !edited {
                self.count += size(n) - 1;
                return;
            }
        }
        let pairs = self.p.pairs(n, paired);
        for (k, (ch, pc)) in blocks(n).zip(&pairs).enumerate() {
            self.node(ch, *pc, self.p.misplaced(&pairs, k, paired));
        }
    }
}

/// Assembles the result: granted subtrees are copied from the page, continuations take their node's id, and
/// every other new node loses any id the page holds. Below a lost untouched claim, free nodes go first come.
pub(super) struct Build<'p, 'i, 'a> {
    pairing: &'p Pairing<'i, 'a>,
    plan: Plan,
    count: usize,
}

flag! {
    /// Whether a node has a planned place.
    enum Placement { Unplanned, Planned }
}

impl<'p, 'i, 'a> Build<'p, 'i, 'a> {
    pub(super) fn new(pairing: &'p Pairing<'i, 'a>, plan: Plan) -> Build<'p, 'i, 'a> {
        Build {
            pairing,
            plan,
            count: 0,
        }
    }

    /// The page's blocks, each with whether it is a current block copied as stored (no repair needed).
    pub(super) fn doc(mut self, new: &Node) -> Vec<(Node, bool)> {
        if let Some(kept) = self.kept(0) {
            return kept.content.iter().map(|b| (b.clone(), true)).collect();
        }
        self.count = 1;
        let mut pairs = self.pairing.pairs(new, Some(0)).into_iter();
        new.content
            .iter()
            .map(|ch| {
                if is_block(ch) {
                    self.node(ch, pairs.next().flatten(), Placement::Planned)
                } else {
                    (ch.clone(), false)
                }
            })
            .collect()
    }

    fn kept(&self, ni: usize) -> Option<&'a Node> {
        self.plan
            .keeps
            .get(&ni)
            .and_then(|&c| self.pairing.ix.get(c))
            .map(|e| e.node)
    }

    fn node(&mut self, n: &Node, paired: Option<usize>, unplanned: Placement) -> (Node, bool) {
        let ni = self.count;
        self.count += 1;
        if let Some(kept) = self.kept(ni) {
            self.count += size(n) - 1;
            return (kept.clone(), true);
        }
        let mut pairs = self.pairing.pairs(n, paired).into_iter();
        let own = self
            .plan
            .conts
            .get(&ni)
            .copied()
            .or_else(|| self.first_come(paired, unplanned));
        if let Some(mut out) = own.and_then(|c| self.patched(c, n)) {
            self.count += size(n) - 1;
            self.claim(&mut out, own);
            return (out, false);
        }
        let mut out = Node {
            kind: n.kind.clone(),
            attrs: n.attrs.clone(),
            marks: n.marks.clone(),
            ..Node::default()
        };
        out.text.clone_from(&n.text);
        let below = unplanned == Placement::Unplanned || self.plan.lost.contains(&ni);
        out.content = n
            .content
            .iter()
            .map(|ch| {
                if is_block(ch) {
                    self.node(ch, pairs.next().flatten(), Placement::from(below))
                        .0
                } else {
                    ch.clone()
                }
            })
            .collect();
        let ix = self.pairing.ix;
        if let Some((c, e)) = own.and_then(|c| Some((c, ix.get(c)?))) {
            edited::settle(&mut out, n, e.node, ix.canon(c));
        }
        self.claim(&mut out, own);
        (out, false)
    }

    /// The stored subtree with the agent's changes, where the format read it back in another shape.
    fn patched(&self, c: usize, n: &Node) -> Option<Node> {
        let ix = self.pairing.ix;
        let stored = ix.get(c).filter(|_| ix.reshaped(c))?.node;
        super::patch::patch(stored, ix.canon(c)?, n)
    }

    fn first_come(&mut self, paired: Option<usize>, unplanned: Placement) -> Option<usize> {
        let c = paired.filter(|_| unplanned == Placement::Unplanned)?;
        let free = self.plan.used.get_mut(c).filter(|u| !**u)?;
        *free = true;
        Some(c)
    }

    fn claim(&self, n: &mut Node, own: Option<usize>) {
        let ix = self.pairing.ix;
        match own.and_then(|c| ix.get(c)).and_then(|e| e.node.block_id()) {
            Some(id) => {
                n.attrs
                    .insert("blockId".into(), Value::String(id.to_string()));
            }
            None if n.block_id().is_some_and(|id| ix.id(id).is_some()) => {
                n.attrs.remove("blockId");
            }
            None => {}
        }
    }
}
