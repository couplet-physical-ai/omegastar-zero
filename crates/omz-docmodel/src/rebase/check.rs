//! The conflict pass: every node of the three documents against the rules in the README, before anything is built.
use super::side::Side;
use super::tree::{ROOT, Tree, own_eq};
use super::{BlockConflict, ConflictKind};
use std::collections::HashSet;

/// Conflicts in the order found, one per block id.
#[derive(Default)]
pub(super) struct Conflicts {
    pub list: Vec<BlockConflict>,
    seen: HashSet<String>,
}

impl Conflicts {
    pub(super) fn add(&mut self, id: &str, kind: ConflictKind) {
        if self.seen.insert(id.to_string()) {
            self.list.push(BlockConflict {
                block_id: id.to_string(),
                kind,
            });
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.list.is_empty()
    }
}

pub(super) struct Check<'r, 'a> {
    pub b: &'r Tree<'a>,
    pub m: &'r Side<'a>,
    pub c: &'r Side<'a>,
    /// For each base node the agent deleted, the outermost deleted node above it (itself if its parent stays).
    pub del_root: Vec<usize>,
}

impl<'r, 'a> Check<'r, 'a> {
    pub(super) fn new(b: &'r Tree<'a>, m: &'r Side<'a>, c: &'r Side<'a>) -> Check<'r, 'a> {
        let mut del_root: Vec<usize> = (0..b.nodes.len()).collect();
        for i in 1..b.nodes.len() {
            let up = b
                .parent(i)
                .filter(|&p| p != ROOT && m.t.id(b.id_of(p)).is_none());
            if let Some(r) = up.and_then(|p| del_root.get(p).copied()) {
                del_root.get_mut(i).into_iter().for_each(|s| *s = r);
            }
        }
        Check { b, m, c, del_root }
    }

    pub(super) fn run(&self, out: &mut Conflicts) {
        for bi in 1..self.b.nodes.len() {
            self.base_node(bi, out);
        }
        for mi in 1..self.m.t.nodes.len() {
            self.mine_node(mi, out);
        }
        for ci in 1..self.c.t.nodes.len() {
            self.current_node(ci, out);
        }
    }

    fn base_node(&self, bi: usize, out: &mut Conflicts) {
        let id = self.b.id_of(bi);
        match (self.m.t.id(id), self.c.t.id(id)) {
            (Some(mi), Some(ci)) => self.kept_by_both(id, mi, ci, out),
            (Some(mi), None) if self.m.own_at(mi) || self.m.moved_at(mi) => {
                out.add(id, ConflictKind::ChangedDeleted);
            }
            (None, Some(ci)) if self.c.own_at(ci) || self.c.moved_at(ci) => {
                self.deleted_changed(bi, out);
            }
            (None, None) => self.gone_from_both(bi, id, out),
            _ => {}
        }
    }

    /// Own content changed differently, a retyped container whose other side changed inside, or moved by both.
    fn kept_by_both(&self, id: &str, mi: usize, ci: usize, out: &mut Conflicts) {
        let (Some(me), Some(ce)) = (self.m.t.get(mi), self.c.t.get(ci)) else {
            return;
        };
        let own = self.m.own_at(mi) && self.c.own_at(ci) && !own_eq(me, ce);
        let retyped = me.node.kind != ce.node.kind && self.m.dirty_at(mi) && self.c.dirty_at(ci);
        let moved = self.m.moved_at(mi) && self.c.moved_at(ci) && !self.same_place(mi, ci);
        if own || retyped || moved {
            out.add(id, ConflictKind::BothChanged);
        }
    }

    fn same_place(&self, mi: usize, ci: usize) -> bool {
        parent_id(self.m, mi) == parent_id(self.c, ci)
            && self.m.t.prev_id(mi) == self.c.t.prev_id(ci)
    }

    fn deleted_changed(&self, bi: usize, out: &mut Conflicts) {
        let root = self.del_root.get(bi).copied().unwrap_or(bi);
        out.add(self.b.id_of(root), ConflictKind::DeletedChanged);
    }

    /// Not tracked on either side: fine unless one side moved it into a leaf (a table) the other did not.
    fn gone_from_both(&self, bi: usize, id: &str, out: &mut Conflicts) {
        match (owner(self.m, id), owner(self.c, id)) {
            (Some(a), Some(b)) if a != b => out.add(id, ConflictKind::BothChanged),
            (None, Some(_)) => self.deleted_changed(bi, out),
            (Some(_), None) => out.add(id, ConflictKind::ChangedDeleted),
            _ => {}
        }
    }

    /// The agent placed it (new or moved): both sides created the id, or its parent is gone from current.
    fn mine_node(&self, mi: usize, out: &mut Conflicts) {
        let id = self.m.t.id_of(mi);
        let new = self.m.base_of(mi).is_none();
        if new && self.c.t.id(id).is_some() {
            out.add(id, ConflictKind::BothChanged);
        }
        if !(new || self.m.moved_at(mi)) {
            return;
        }
        let parent = self
            .m
            .t
            .parent(mi)
            .filter(|&p| p != ROOT && self.m.base_of(p).is_some());
        if parent.is_some_and(|p| self.c.t.id(self.m.t.id_of(p)).is_none()) {
            out.add(id, ConflictKind::AnchorGone);
        }
    }

    /// A node current placed (new, or where the agent left it) inside a block the agent deleted.
    fn current_node(&self, ci: usize, out: &mut Conflicts) {
        let placed = in_current_place(self.m, self.c, ci);
        let Some(p) = self.c.t.parent(ci).filter(|&p| placed && p != ROOT) else {
            return;
        };
        let Some(pb) = self.c.base_of(p) else { return };
        if self.m.t.id(self.c.t.id_of(p)).is_none() {
            self.deleted_changed(pb, out);
        }
    }
}

/// Current's node `ci` stays where current has it: new in current, or a node the agent kept and did not move.
pub(super) fn in_current_place(m: &Side<'_>, c: &Side<'_>, ci: usize) -> bool {
    c.base_of(ci).is_none() || m.t.id(c.t.id_of(ci)).is_some_and(|mi| m.stays(mi))
}

fn parent_id<'a>(s: &Side<'a>, i: usize) -> Option<&'a str> {
    s.t.parent(i).map(|p| s.t.id_of(p))
}

/// The id of the leaf holding `id` inside it.
fn owner<'a>(s: &Side<'a>, id: &str) -> Option<&'a str> {
    s.t.inner(id).map(|l| s.t.id_of(l))
}
