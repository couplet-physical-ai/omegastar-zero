//! What one read may create, so any input gives a document `validate` accepts without building more first:
//! nodes (past the budget, content degrades to plain text), link and image attribute bytes, and text.
use crate::attrs;
use crate::model::{Doc, Node};
use crate::repair;
use crate::repair::NewIds;
use crate::schema::schema;
use crate::text;
use crate::validate::{MAX_NODES, MAX_TEXT};
use std::cell::Cell;

/// Nodes the reader creates; repair's fillers and the final `fit` keep the document under `MAX_NODES`.
const NODE_BUDGET: usize = MAX_NODES - 2048;
/// Bytes of link and image URLs and captions one page may hold.
const ATTR_BUDGET: usize = MAX_TEXT;

#[derive(Default)]
pub(super) struct Budget {
    nodes: Cell<usize>,
    attrs: Cell<usize>,
    /// `ReadNotes` entries for URLs the rule refused (their text stays).
    refused: Cell<Vec<String>>,
}

impl Budget {
    pub(super) fn over(&self) -> bool {
        self.nodes.get() >= NODE_BUDGET
    }

    /// Nodes left before content degrades to text.
    pub(super) fn room(&self) -> usize {
        NODE_BUDGET.saturating_sub(self.nodes.get())
    }

    pub(super) fn spend(&self, nodes: usize) {
        self.nodes.set(self.nodes.get().saturating_add(nodes));
    }

    /// Notes a URL refused for a `link`, `image`, `card` or `embed` (scheme, host and reason only).
    pub(super) fn refuse(&self, what: &str, url: &str) {
        let mut all = self.refused.take();
        all.push(attrs::refusal(what, url));
        self.refused.set(all);
    }

    pub(super) fn take_refused(&self) -> Vec<String> {
        self.refused.take()
    }

    /// Spends `bytes` of attribute room; false (nothing spent) when they do not fit.
    pub(super) fn attr(&self, bytes: usize) -> bool {
        let used = self.attrs.get().saturating_add(bytes);
        let ok = used <= ATTR_BUDGET;
        if ok {
            self.attrs.set(used);
        }
        ok
    }
}

/// Appends the text of `n` (a block or inline node): inline atoms as words, a line per textblock.
pub(super) fn spill(n: &Node, out: &mut String) {
    if out.len() >= MAX_TEXT {
        return;
    }
    if schema().node(&n.kind).is_some_and(|(_, s)| s.inline) {
        out.push_str(&text::inline_text(n));
        return;
    }
    n.content.iter().for_each(|c| spill(c, out));
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

/// Cuts the text of `n`'s subtree to `left` bytes in document order (empty text nodes are dropped by repair).
pub(super) fn cap_text(n: &mut Node, left: &mut usize) {
    if let Some(t) = &mut n.text {
        let keep = t.floor_char_boundary((*left).min(t.len()));
        t.truncate(keep);
        *left -= keep;
    }
    n.content.iter_mut().for_each(|c| cap_text(c, left));
}

/// The whole read's text budget.
pub(super) fn text_budget() -> usize {
    MAX_TEXT
}

/// `doc` cut to `MAX_NODES` in document order when repair's fillers pushed it past (rare, hostile input).
pub(crate) fn fit(doc: Doc) -> Doc {
    if count(doc.root()) <= MAX_NODES {
        return doc;
    }
    let mut root = doc.into_node();
    let mut left = NODE_BUDGET;
    cut(&mut root, &mut left);
    repair::repair_with(root, NewIds::Deterministic)
}

fn count(n: &Node) -> usize {
    1 + n.content.iter().map(count).sum::<usize>()
}

fn cut(n: &mut Node, left: &mut usize) {
    *left = left.saturating_sub(1);
    let mut keep = 0;
    for c in &mut n.content {
        if *left == 0 {
            break;
        }
        cut(c, left);
        keep += 1;
    }
    n.content.truncate(keep);
}
