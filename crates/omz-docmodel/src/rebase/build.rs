// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Assembles the result top-down: each node takes its own content from the side that changed it (current when
//! neither did), a leaf whole; children are current's list with the agent's moved and new runs at their anchors.
use super::ConflictKind;
use super::check::{Conflicts, in_current_place};
use super::side::Side;
use super::tree::{Entry, ROOT};
use crate::model::Node;
use crate::repair::repair_children_at;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use serde_json::Map;
use std::collections::{HashMap, HashSet};
use std::mem;

pub(super) struct Build<'r, 'a> {
    pub m: &'r Side<'a>,
    pub c: &'r Side<'a>,
    pub seen: HashSet<&'a str>,
    pub out: &'r mut Conflicts,
}

enum Slot {
    Cur(usize),
    Mine(usize),
}

/// A maximal run of children the agent placed (new or moved), between the nearest children it left in place.
struct Run<'a> {
    left: Option<&'a str>,
    nodes: Vec<usize>,
    right: Option<&'a str>,
}

#[derive(Clone, Copy)]
enum At<'a> {
    Start,
    After(&'a str),
    Before(&'a str),
    End,
}

#[derive(Default)]
struct Placed<'a> {
    start: Vec<usize>,
    end: Vec<usize>,
    after: HashMap<&'a str, Vec<usize>>,
    before: HashMap<&'a str, Vec<usize>>,
}

impl<'r, 'a> Build<'r, 'a> {
    pub(super) fn root(&mut self) -> Node {
        let kids = self.kids(Some(ROOT), Some(ROOT), 1);
        Node::element("doc", Map::new(), fit("doc", kids, 1))
    }

    fn node(&mut self, mi: Option<usize>, ci: Option<usize>, depth: usize) -> Option<Node> {
        let (side, i) = self.own_source(mi, ci)?;
        let e = side.t.get(i)?;
        if !self.seen.insert(e.id) || depth > MAX_DEPTH || too_deep(e, depth) {
            self.out.add(e.id, ConflictKind::BothChanged);
            return None;
        }
        if e.leaf {
            return Some(e.node.clone());
        }
        let mut n = Node::element(&e.node.kind, e.node.attrs.clone(), Vec::new());
        n.marks.clone_from(&e.node.marks);
        n.content = fit(&n.kind, self.kids(mi, ci, depth), depth);
        Some(n)
    }

    /// The agent's own content when it changed it, else current's.
    fn own_source(&self, mi: Option<usize>, ci: Option<usize>) -> Option<(&'r Side<'a>, usize)> {
        match (mi, ci) {
            (Some(m), Some(c)) => Some(if self.m.own_at(m) {
                (self.m, m)
            } else {
                (self.c, c)
            }),
            (Some(m), None) => Some((self.m, m)),
            (None, Some(c)) => Some((self.c, c)),
            (None, None) => None,
        }
    }

    fn kids(&mut self, mi: Option<usize>, ci: Option<usize>, depth: usize) -> Vec<Node> {
        let (m, c) = (self.m, self.c);
        let cur: Vec<usize> = ci.map_or_default(|p| {
            c.t.kids(p)
                .iter()
                .copied()
                .filter(|&k| in_current_place(m, c, k))
                .collect()
        });
        let slots = self.place(mi, &cur);
        let mut out = Vec::with_capacity(slots.len());
        for s in slots {
            let n = match s {
                Slot::Cur(k) => self.node(m.t.id(c.t.id_of(k)), Some(k), depth + 1),
                Slot::Mine(k) => self.node(Some(k), c.t.id(m.t.id_of(k)), depth + 1),
            };
            out.extend(n);
        }
        out
    }

    /// Current's children in current's order, each run of the agent's after its left anchor, else before its right
    /// one (the parent's start and end count when the run is first or last); with neither, `AnchorGone`.
    fn place(&mut self, mi: Option<usize>, cur: &[usize]) -> Vec<Slot> {
        let c = self.c;
        let here: HashSet<&str> = cur.iter().map(|&k| c.t.id_of(k)).collect();
        let mut p = Placed::default();
        for run in self.runs(mi) {
            match anchor(&run, &here) {
                Some(at) => p.put(at, &run.nodes),
                None => run
                    .nodes
                    .iter()
                    .for_each(|&k| self.out.add(self.m.t.id_of(k), ConflictKind::AnchorGone)),
            }
        }
        let mut slots: Vec<Slot> = p.start.drain(..).map(Slot::Mine).collect();
        for &k in cur {
            let id = c.t.id_of(k);
            slots.extend(p.before.remove(id).into_iter().flatten().map(Slot::Mine));
            slots.push(Slot::Cur(k));
            slots.extend(p.after.remove(id).into_iter().flatten().map(Slot::Mine));
        }
        slots.extend(p.end.into_iter().map(Slot::Mine));
        slots
    }

    fn runs(&self, mi: Option<usize>) -> Vec<Run<'a>> {
        let m = self.m;
        let mut out = Vec::new();
        let mut run = Run {
            left: None,
            nodes: Vec::new(),
            right: None,
        };
        for &k in mi.map_or(&[][..], |p| m.t.kids(p)) {
            if !m.stays(k) {
                run.nodes.push(k);
                continue;
            }
            let id = m.t.id_of(k);
            let done = mem::replace(
                &mut run,
                Run {
                    left: Some(id),
                    nodes: Vec::new(),
                    right: None,
                },
            );
            if !done.nodes.is_empty() {
                out.push(Run {
                    right: Some(id),
                    ..done
                });
            }
        }
        if !run.nodes.is_empty() {
            out.push(run);
        }
        out
    }
}

fn anchor<'a>(run: &Run<'a>, here: &HashSet<&str>) -> Option<At<'a>> {
    match run.left {
        None => return Some(At::Start),
        Some(l) if here.contains(l) => return Some(At::After(l)),
        Some(_) => {}
    }
    match run.right {
        None => Some(At::End),
        Some(r) if here.contains(r) => Some(At::Before(r)),
        Some(_) => None,
    }
}

impl<'a> Placed<'a> {
    fn put(&mut self, at: At<'a>, nodes: &[usize]) {
        match at {
            At::Start => self.start.extend(nodes),
            At::End => self.end.extend(nodes),
            At::After(id) => self.after.entry(id).or_default().extend(nodes),
            At::Before(id) => self.before.entry(id).or_default().extend(nodes),
        }
    }
}

/// A leaf placed deeper than it was whose content would pass `MAX_DEPTH` there.
fn too_deep(e: &Entry<'_>, depth: usize) -> bool {
    depth > e.depth && depth + height(e.node, MAX_DEPTH) > MAX_DEPTH + 1
}

fn height(n: &Node, budget: usize) -> usize {
    if budget == 0 {
        return 1;
    }
    1 + n
        .content
        .iter()
        .map(|c| height(c, budget - 1))
        .max()
        .unwrap_or(0)
}

/// Children that do not fit the parent's content expression (both sides deleted around them) are repaired.
fn fit(kind: &str, kids: Vec<Node>, depth: usize) -> Vec<Node> {
    let s = schema();
    let types: Option<Vec<usize>> = kids
        .iter()
        .map(|k| s.node(&k.kind).map(|(i, _)| i))
        .collect();
    let spec = s.node(kind).and_then(|(_, sp)| sp.content.as_ref());
    if spec.zip(types).is_some_and(|(expr, t)| expr.matches(&t)) {
        return kids;
    }
    repair_children_at(kind, kids, depth + 1)
}
