// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Inline content before writing: newlines as hard breaks, marks atoms cannot carry dropped, and whitespace at the
//! edges of `**`/`_`/`~~` spans moved outside them (markdown cannot express it).
use super::inline::DELIMITED;
use crate::model::{Mark, Node};
use crate::norm::merge_text;
use serde_json::Map;

pub(super) fn is_break(n: &Node) -> bool {
    n.kind == "hardBreak"
}

/// Newlines become hard breaks, hard breaks and atoms lose marks they cannot carry, edge whitespace is hoisted.
pub(super) fn normalize(nodes: &[Node]) -> Vec<Node> {
    let mut out = Vec::with_capacity(nodes.len());
    for n in nodes {
        let mut n = n.clone();
        if is_break(&n) {
            n.marks.clear();
        } else if !n.is_text() {
            n.marks.retain(|m| m.kind != "code");
        }
        match n.text.take() {
            Some(t) if t.contains(['\n', '\r']) => split_lines(&t, &n.marks, &mut out),
            t => {
                n.text = t;
                out.push(n);
            }
        }
    }
    let mut out = merge_text(out);
    if !out.iter().any(edge_space) {
        return out;
    }
    for _ in 0..2 {
        for mark in DELIMITED {
            out = hoist(out, mark, Side::Leading);
            out = hoist(out, mark, Side::Trailing);
        }
    }
    merge_text(out)
}

/// A delimited span's text starting or ending with whitespace (the only thing hoisting changes).
fn edge_space(n: &Node) -> bool {
    let edge = n
        .text
        .as_deref()
        .is_some_and(|t| t.starts_with(char::is_whitespace) || t.ends_with(char::is_whitespace));
    edge && DELIMITED.iter().any(|k| has(n, k))
}

fn split_lines(t: &str, marks: &[Mark], out: &mut Vec<Node>) {
    for (i, line) in t.split(['\n', '\r']).enumerate() {
        if i > 0 {
            out.push(Node::element("hardBreak", Map::new(), Vec::new()));
        }
        if !line.is_empty() {
            out.push(Node::text(line, marks.to_vec()));
        }
    }
}

pub(super) fn has(n: &Node, kind: &str) -> bool {
    n.marks.iter().any(|m| m.kind == kind)
}

flag! {
    /// Which end of a run.
    enum Side { Leading, Trailing }
}

/// Moves whitespace at the start (or end) of every run of `kind` out of the run.
fn hoist(nodes: Vec<Node>, kind: &str, leading: Side) -> Vec<Node> {
    let mut nodes = nodes;
    if leading == Side::Trailing {
        nodes.reverse();
    }
    let mut out: Vec<Node> = Vec::with_capacity(nodes.len());
    let mut in_run = false;
    for mut n in nodes {
        if has(&n, kind) && !in_run && n.is_text() {
            out.extend(peel(&mut n, kind, leading));
        }
        let keep = n.text.as_deref() != Some("");
        in_run = has(&n, kind) && keep;
        out.extend(keep.then_some(n));
    }
    if leading == Side::Trailing {
        out.reverse();
    }
    out
}

/// Cuts the leading (or trailing) whitespace off a text node and returns it without mark `kind`.
fn peel(n: &mut Node, kind: &str, leading: Side) -> Option<Node> {
    let t = n.text.take().unwrap_or_default();
    let core = if leading == Side::Leading {
        t.trim_start()
    } else {
        t.trim_end()
    };
    let ws = if leading == Side::Leading {
        t.get(..t.len() - core.len()).unwrap_or_default()
    } else {
        t.get(core.len()..).unwrap_or_default()
    };
    let marks: Vec<Mark> = n.marks.iter().filter(|m| m.kind != kind).cloned().collect();
    let cut = (!ws.is_empty()).then(|| Node::text(ws, marks));
    n.text = Some(core.to_string());
    cut
}
