// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Lenient normalization of any node tree (Yjs, markdown, HTML, Confluence) into a valid `Doc`. Depth counts like
//! `validate` (doc = 1): a node at `MAX_DEPTH` has no children, and one that needs them is dropped.
mod clean;
mod fill;
mod full;
mod parts;
mod tally;

use crate::content::{ContentExpr, MatchState};
use crate::ids::IdFiller;
use crate::model::{Doc, Mark, Node};
use crate::norm::{dedupe_marks, fixup, merge_text};
use crate::schema::{NodeSpec, Schema, schema};
use crate::validate::MAX_DEPTH;
use clean::clean_attrs_noted;
use fill::fillable_at;
use parts::{code_text, embed_or_card, required_fallback, strip_marks, unwrap_or_text};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::VecDeque;
use tally::Found;

use crate::repair::tally::Entry;
pub(crate) use clean::clean_attrs;
pub use full::repair_full;
pub(crate) use parts::default_attrs;
use std::mem;
pub(crate) use tally::{Fixes, strip_nul};

/// Repairs `root` into a valid document and fills ids.
pub fn repair(root: Node) -> Doc {
    repair_with(root, NewIds::Random)
}

flag! {
    /// How repair ids the nodes it creates.
    pub(crate) enum NewIds { Deterministic, Random }
}

/// `repair` with deterministic ids for nodes it has to create (so re-reading the same Yjs doc is stable).
pub(crate) fn repair_with(root: Node, deterministic: NewIds) -> Doc {
    repair_counted(root, deterministic).0
}

/// `repair_with` plus what it changed in place: attr values clamped or reset and U+0000 removed, by block id.
pub(crate) fn repair_counted(mut root: Node, deterministic: NewIds) -> (Doc, Fixes) {
    let cut = full::prune(&mut root);
    let s = schema();
    let top = s.top_name().to_owned();
    let content = if root.kind == top {
        root.content
    } else {
        vec![root]
    };
    let mut doc = Node {
        kind: top.clone(),
        ..Node::default()
    };
    let r = Repairer::new(s);
    doc.content = r.children(&top, content, 2).unwrap_or_default();
    let mut filler = IdFiller::default();
    filler.deterministic = deterministic == NewIds::Deterministic;
    filler.fill(s, &mut doc);
    let mut fixes = r.fixes.into_inner();
    fixes.cut = cut.or(fixes.cut);
    (Doc(doc), fixes)
}

/// Repairs children destined for a `parent` node whose children sit at `depth`, without filling ids.
pub(crate) fn repair_children_at(parent: &str, content: Vec<Node>, depth: usize) -> Vec<Node> {
    Repairer::new(schema())
        .children(parent, content, depth)
        .unwrap_or_default()
}

/// `repair_children_at` keeping U+0000 in text, so a Yjs text run and its read count the same units (writes).
pub(crate) fn repair_children_raw(parent: &str, content: Vec<Node>, depth: usize) -> Vec<Node> {
    let r = Repairer {
        keep_nul: true,
        ..Repairer::new(schema())
    };
    r.children(parent, content, depth).unwrap_or_default()
}

/// Normalizes one node at `depth` on its own (its content fitted, not the node to a parent): usually one node,
/// none when it cannot be valid, its text for an inline atom missing a required attr.
pub(crate) fn normalize_node(n: Node, depth: usize) -> Vec<Node> {
    Repairer::new(schema()).node(n, depth)
}

/// What fitting a parent's content did with one input child.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Fate {
    /// Dropped or unwrapped: the child is not in the result as itself.
    #[default]
    Lost,
    /// In the result unchanged, at the same level, at this index of the fitted content.
    Kept(usize),
    /// Moved into a wrapper the fit created.
    Wrapped,
}

/// Fits already normalized children (`(node, index of the input it came from)`) into `parent` at `depth`;
/// returns the content and, per input index (`inputs` of them), what became of it.
pub(crate) fn fit_tracked(
    parent: &str,
    kids: Vec<(Node, usize)>,
    inputs: usize,
    depth: usize,
) -> (Vec<Node>, Vec<Fate>) {
    let s = schema();
    let mut fates = vec![Fate::Lost; inputs];
    let Some((_, pspec)) = s.node(parent) else {
        return (Vec::new(), fates);
    };
    let tagged = kids.into_iter().map(|(n, i)| (n, Some(i))).collect();
    let out = Repairer::new(s)
        .fit(pspec, tagged, depth, &mut fates)
        .unwrap_or_default();
    (out, fates)
}

type Tagged = (Node, Option<usize>);

struct Repairer<'a> {
    s: &'a Schema,
    /// What cleaning changed in place (only the Yjs read reports it).
    fixes: RefCell<Fixes>,
    keep_nul: bool,
}

impl<'a> Repairer<'a> {
    fn new(s: &'a Schema) -> Self {
        Repairer {
            s,
            fixes: RefCell::default(),
            keep_nul: false,
        }
    }

    /// Normalizes one node at `depth`; an empty result drops it, several splice unwrapped children.
    fn node(&self, n: Node, depth: usize) -> Vec<Node> {
        let Some((_, spec)) = self.s.node(&n.kind) else {
            if depth >= 2 * MAX_DEPTH {
                return Vec::new();
            }
            return n
                .content
                .into_iter()
                .flat_map(|c| self.node(c, depth + 1))
                .collect();
        };
        if spec.is_text() {
            return self.text(n);
        }
        if n.kind == "embed" {
            return self.embed(n);
        }
        self.element(n, spec, depth)
    }

    /// A known non-text node: attrs and marks cleaned, content fitted; its changes count only when it is kept.
    fn element(&self, mut n: Node, spec: &NodeSpec, depth: usize) -> Vec<Node> {
        let mut found = Found::default();
        n.attrs = clean_attrs_noted(&spec.attrs, mem::take(&mut n.attrs), &mut found);
        n.marks = if spec.inline {
            self.clean_marks(mem::take(&mut n.marks), &mut found)
        } else {
            Vec::new()
        };
        n.text = None;
        let own = n.block_id().map(String::from);
        let entered = self.fixes.borrow_mut().enter(own.as_deref());
        let content = self.content(spec, mem::take(&mut n.content), depth);
        self.fixes.borrow_mut().leave(Entry::from(entered));
        let Some(content) = content else {
            return Vec::new();
        };
        n.content = content;
        fixup(&mut n);
        if spec.missing_required(&n.attrs).is_some() {
            self.fixes.borrow_mut().nul(found.nul);
            return required_fallback(spec, n);
        }
        self.fixes.borrow_mut().commit(own.as_deref(), &found);
        vec![n]
    }

    fn embed(&self, n: Node) -> Vec<Node> {
        let own = n.block_id().map(String::from);
        let mut found = Found::default();
        let out = embed_or_card(n, &mut found);
        if out.first().is_some_and(|e| e.kind == "embed") {
            self.fixes.borrow_mut().commit(own.as_deref(), &found);
        }
        out
    }

    /// A node's content at `depth`; `None` when no valid content exists there (nothing fits under `MAX_DEPTH`).
    fn content(&self, spec: &NodeSpec, kids: Vec<Node>, depth: usize) -> Option<Vec<Node>> {
        let Some(expr) = &spec.content else {
            return Some(Vec::new());
        };
        if depth >= MAX_DEPTH {
            if kids.iter().any(|k| !k.plain_text().is_empty()) {
                self.fixes.borrow_mut().lost_text();
            }
            return expr.allows_empty().then(Vec::new);
        }
        self.children(&spec.name, kids, depth + 1)
    }

    /// A text node without U+0000 (PostgreSQL cannot store it); its changes count under the enclosing block.
    fn text(&self, mut n: Node) -> Vec<Node> {
        let mut found = Found::default();
        let t = n.text.take().unwrap_or_default();
        let t = if self.keep_nul {
            t
        } else {
            strip_nul(&t, &mut found.nul)
        };
        let marks = self.clean_marks(n.marks, &mut found);
        self.fixes.borrow_mut().commit(None, &found);
        if t.is_empty() {
            return Vec::new();
        }
        vec![Node::text(&t, marks)]
    }

    fn clean_marks(&self, marks: Vec<Mark>, found: &mut Found) -> Vec<Mark> {
        let kept: Vec<Mark> = marks
            .into_iter()
            .filter_map(|m| {
                let (_, spec) = self.s.mark(&m.kind)?;
                let attrs = clean_attrs_noted(&spec.attrs, m.attrs, found);
                let dead_link = m.kind == "link" && attrs.get("href").is_none_or(Value::is_null);
                (!dead_link).then_some(Mark {
                    kind: m.kind,
                    attrs,
                })
            })
            .collect();
        dedupe_marks(self.s, kept)
    }

    /// Repairs the children (at `depth`) of a `parent` node so they match its content expression.
    fn children(&self, parent: &str, kids: Vec<Node>, depth: usize) -> Option<Vec<Node>> {
        let (_, pspec) = self.s.node(parent)?;
        let mut flat: Vec<Node> = kids.into_iter().flat_map(|k| self.node(k, depth)).collect();
        if pspec.code {
            flat = code_text(flat);
        }
        let tagged = merge_text(flat).into_iter().map(|n| (n, None)).collect();
        let fitted = self.fit(pspec, tagged, depth, &mut [])?;
        Some(merge_text(strip_marks(self.s, pspec, fitted)))
    }

    /// Greedy fit against the content NFA: keep, wrap, unwrap, or drop each child; then fill the end.
    fn fit(
        &self,
        pspec: &NodeSpec,
        kids: Vec<Tagged>,
        depth: usize,
        fates: &mut [Fate],
    ) -> Option<Vec<Node>> {
        let expr = pspec.content.as_ref()?;
        let mut st = expr.start();
        let mut out: Vec<Node> = Vec::with_capacity(kids.len());
        let mut queue: VecDeque<Tagged> = kids.into();
        while let Some((k, origin)) = queue.pop_front() {
            if let Some(next) = self.type_of(&k).and_then(|t| expr.step(&st, t)) {
                st = next;
                mark(fates, origin, Fate::Kept(out.len()));
                out.push(k);
                continue;
            }
            if let Some((wrapped, next)) =
                self.wrap(expr, &st, (k.clone(), origin), &mut queue, (depth, fates))
            {
                st = next;
                out.push(wrapped);
                continue;
            }
            for c in self.unwrap_noted(k, depth).into_iter().rev() {
                queue.push_front((c, None));
            }
        }
        if !expr.accepts(&st) {
            let fill = expr.fill_end(&st, &|t| fillable_at(t, depth))?;
            out.extend(fill.into_iter().map(|t| self.create(t, depth)));
        }
        Some(out)
    }

    /// `unwrap_or_text`, noting text it drops at `MAX_DEPTH` (nothing can wrap it there) as a cut.
    fn unwrap_noted(&self, k: Node, depth: usize) -> Vec<Node> {
        let had_text = depth >= MAX_DEPTH && !k.plain_text().is_empty();
        let parts = unwrap_or_text(k, self.s);
        if had_text && parts.is_empty() {
            self.fixes.borrow_mut().lost_text();
        }
        parts
    }

    fn type_of(&self, n: &Node) -> Option<usize> {
        self.s.node(&n.kind).map(|(i, _)| i)
    }

    /// Wraps `first` (and following inline siblings) in the first allowed wrapper whose content takes them.
    #[expect(
        clippy::too_many_arguments,
        reason = "each argument is an independent input; a struct would only rename them"
    )]
    fn wrap(
        &self,
        expr: &ContentExpr,
        st: &MatchState,
        first: Tagged,
        rest: &mut VecDeque<Tagged>,
        (depth, fates): (usize, &mut [Fate]),
    ) -> Option<(Node, MatchState)> {
        let t = self.type_of(&first.0)?;
        if depth >= MAX_DEPTH {
            return None;
        }
        let inline = self.s.nodes.get(t)?.inline;
        let w = expr
            .allowed_types(st)
            .into_iter()
            .find(|&w| self.wraps(w, t, depth))?;
        let wspec = self.s.nodes.get(w)?;
        let mut group = vec![first];
        while inline
            && rest.front().is_some_and(|n| {
                self.type_of(&n.0)
                    .is_some_and(|x| self.s.nodes.get(x).is_some_and(|s| s.inline))
            })
        {
            group.extend(rest.pop_front());
        }
        let mut node = Node {
            kind: wspec.name.clone(),
            attrs: default_attrs(wspec),
            ..Node::default()
        };
        for (_, origin) in &group {
            mark(fates, *origin, Fate::Wrapped);
        }
        let nodes = group.into_iter().map(|(n, _)| n).collect();
        let content = self.children(&wspec.name, nodes, depth + 1);
        node.content = content.unwrap_or_else(|| self.create(w, depth).content);
        Some((node, expr.step(st, w)?))
    }

    /// True when a `w` created at `depth` can take a first child of type `t`.
    fn wraps(&self, w: usize, t: usize, depth: usize) -> bool {
        let Some(wspec) = self.s.nodes.get(w) else {
            return false;
        };
        let takes = wspec
            .content
            .as_ref()
            .is_some_and(|c| c.step(&c.start(), t).is_some());
        takes && fillable_at(w, depth)
    }

    /// A default node of type `t` at `depth` with its required content filled.
    fn create(&self, t: usize, depth: usize) -> Node {
        let Some(spec) = self.s.nodes.get(t) else {
            return Node::default();
        };
        let mut n = Node {
            kind: spec.name.clone(),
            attrs: default_attrs(spec),
            ..Node::default()
        };
        if let Some(c) = &spec.content
            && depth < MAX_DEPTH
        {
            let fill = c
                .fill_end(&c.start(), &|x| fillable_at(x, depth + 1))
                .unwrap_or_default();
            n.content = fill
                .into_iter()
                .map(|x| self.create(x, depth + 1))
                .collect();
        }
        n
    }
}

fn mark(fates: &mut [Fate], origin: Option<usize>, fate: Fate) {
    if let Some(f) = origin.and_then(|i| fates.get_mut(i)) {
        *f = fate;
    }
}
