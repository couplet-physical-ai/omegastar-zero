// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The page limits (`MAX_NODES`, `MAX_TEXT`) as one budget spent in read order. `write_y` resumes each container's
//! read from the state the page read reached there, so it stops at the same element as `read_y`.
use crate::model::Node;
use crate::repair::normalize_node;
use crate::schema::schema;
use crate::validate::{MAX_NODES, MAX_TEXT};
use serde_json::{Map, Value};

/// Nodes and text bytes read so far, the node limit (the root aside), and whether the read stopped there.
#[derive(Clone, Copy, Debug)]
pub(super) struct Budget {
    nodes: usize,
    text: usize,
    limit: usize,
    pub cut: bool,
}

impl Budget {
    pub(super) fn page(limit: usize) -> Self {
        Budget {
            nodes: 0,
            text: 0,
            limit,
            cut: false,
        }
    }

    /// A budget nothing fits in: a read from it keeps every child as it is.
    pub(super) fn spent() -> Self {
        Budget {
            nodes: 0,
            text: 0,
            limit: 0,
            cut: true,
        }
    }

    /// Takes `nodes` nodes and `text` bytes when they fit; otherwise the read stops here for good.
    pub(super) fn take(&mut self, nodes: usize, text: usize) -> bool {
        let (n, t) = (
            self.nodes.saturating_add(nodes),
            self.text.saturating_add(text),
        );
        self.cut = self.cut || n > self.limit || t > MAX_TEXT;
        if !self.cut {
            (self.nodes, self.text) = (n, t);
        }
        !self.cut
    }

    pub(super) fn used(&self) -> usize {
        self.nodes
    }
}

/// Reads with lower node limits until the read repairs to at most `MAX_NODES` nodes (`read` returns its result,
/// that size and the nodes it took). Only fillers for damaged content need a second pass.
pub(super) fn settle<R>(mut read: impl FnMut(Budget) -> (R, usize, usize)) -> R {
    let (mut limit, mut round) = (MAX_NODES - 1, 0);
    loop {
        let (out, size, used) = read(Budget::page(limit));
        let Some(lower) = lower_limit(used, size, round) else {
            return out;
        };
        (limit, round) = (lower, round + 1);
    }
}

/// Scales the limit down by how far `size` overshot (halving after a few rounds), always below `used`.
fn lower_limit(used: usize, size: usize, round: usize) -> Option<usize> {
    if size <= MAX_NODES || used == 0 {
        return None;
    }
    let lower = if round < 8 {
        used.saturating_mul(MAX_NODES) / size
    } else {
        used / 2
    };
    Some(lower.min(used - 1))
}

/// How many nodes `nodes` hold, descendants included.
pub(super) fn size(nodes: &[Node]) -> usize {
    let mut stack: Vec<&Node> = nodes.iter().collect();
    let mut n = 0;
    while let Some(x) = stack.pop() {
        n += 1;
        stack.extend(&x.content);
    }
    n
}

flag! {
    /// What an element sits in.
    pub(super) enum Inside { Code, Prose }
}

/// Text an element adds by itself: a hard break in code reads as "\n", an inline atom missing a required attr
/// as its text (`repair`'s fallback).
pub(super) fn own_text(
    kind: &str,
    attrs: &Map<String, Value>,
    in_code: Inside,
    depth: usize,
) -> usize {
    if kind == "hardBreak" {
        return usize::from(in_code == Inside::Code);
    }
    let inline = schema().node(kind).is_some_and(|(_, s)| s.inline);
    if !inline || super::damage::unreadable_reason(kind, attrs).is_none() {
        return 0;
    }
    let atom = Node::element(kind, attrs.clone(), Vec::new());
    normalize_node(atom, depth)
        .iter()
        .filter_map(|n| n.text.as_ref())
        .map(String::len)
        .sum()
}

/// A block the cut ran through is left out whole when it is a textblock (never shown in part) or a container whose
/// read content would need fillers.
pub(super) fn cut_short<'n>(kind: &str, content: impl IntoIterator<Item = &'n Node>) -> bool {
    let s = schema();
    let Some((_, spec)) = s.node(kind) else {
        return true;
    };
    if spec.code || spec.inline_content(s) {
        return true;
    }
    let Some(expr) = &spec.content else {
        return false;
    };
    let types: Vec<usize> = content
        .into_iter()
        .filter_map(|c| s.node(&c.kind).map(|(i, _)| i))
        .collect();
    !expr.matches(&types)
}
