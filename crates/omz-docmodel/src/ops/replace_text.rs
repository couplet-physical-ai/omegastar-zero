// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! `replace_text`: first occurrence of a string in a block's text. Inline atoms (mentions, page links) split the
//! text, so a match never spans one; the replacement takes the marks of the first matched character.
use super::OpError;
use crate::model::{Mark, Node};
use crate::norm::merge_text;
use crate::schema::schema;
use std::mem;

const ATOM: char = '\u{FFFC}';

/// Replaces the first occurrence of `find` in `node` (or in its first descendant textblock containing it).
pub(super) fn replace_first(
    node: &mut Node,
    find: &str,
    replace: &str,
    at: (&str, usize),
) -> Result<(), OpError> {
    let (block_id, index) = at;
    if find.is_empty() || find.contains(ATOM) {
        return Err(OpError::NotAllowed {
            index,
            message: "`find` must be a non-empty plain string".into(),
        });
    }
    if replace_in(node, find, replace) {
        return Ok(());
    }
    Err(OpError::TextNotFound {
        index,
        block_id: block_id.to_string(),
        find: find.to_string(),
    })
}

fn replace_in(node: &mut Node, find: &str, replace: &str) -> bool {
    let textblock = schema()
        .node(&node.kind)
        .is_some_and(|(_, s)| s.inline_content(schema()) || s.code);
    if textblock {
        return replace_inline(node, find, replace);
    }
    node.content
        .iter_mut()
        .any(|c| replace_in(c, find, replace))
}

/// Where each inline node sits in the flattened text: byte range, and whether it is text (an atom is one `ATOM`).
struct Span {
    start: usize,
    end: usize,
    text: bool,
}

/// The block's text with one `ATOM` per inline atom, and each node's span in it (one copy of the text, no more).
fn flatten(content: &[Node]) -> (String, Vec<Span>) {
    let mut flat = String::new();
    let mut spans = Vec::with_capacity(content.len());
    for n in content {
        let start = flat.len();
        match n.text.as_deref() {
            Some(t) if n.is_text() => flat.push_str(t),
            _ => flat.push(ATOM),
        }
        spans.push(Span {
            start,
            end: flat.len(),
            text: n.is_text(),
        });
    }
    (flat, spans)
}

fn replace_inline(node: &mut Node, find: &str, replace: &str) -> bool {
    let (flat, spans) = flatten(&node.content);
    let Some(b) = flat.find(find) else {
        return false;
    };
    drop(flat);
    let e = b + find.len();
    let first = spans
        .iter()
        .position(|s| s.text && s.start <= b && b < s.end);
    let marks = first
        .and_then(|k| node.content.get(k))
        .map_or_default(|n| n.marks.clone());
    let old = mem::take(&mut node.content);
    node.content = merge_text(splice(old, &spans, (b, e), (replace, &marks)));
    true
}

/// The inline content with bytes `[b, e)` of the flattened text replaced by `with` (text and its marks).
fn splice(
    old: Vec<Node>,
    spans: &[Span],
    (b, e): (usize, usize),
    with: (&str, &[Mark]),
) -> Vec<Node> {
    let mut out: Vec<Node> = Vec::with_capacity(old.len() + 2);
    let mut placed = false;
    for (n, sp) in old.into_iter().zip(spans) {
        if sp.end <= b || sp.start >= e {
            out.push(n);
            continue;
        }
        let t = n.text.as_deref().unwrap_or("");
        let (lo, hi) = (b.saturating_sub(sp.start), e.min(sp.end) - sp.start);
        if lo > 0 {
            out.push(Node::text(t.get(..lo).unwrap_or_default(), n.marks.clone()));
        }
        if !placed && !with.0.is_empty() {
            out.push(Node::text(with.0, with.1.to_vec()));
        }
        placed = true;
        if hi < t.len() {
            out.push(Node::text(t.get(hi..).unwrap_or_default(), n.marks.clone()));
        }
    }
    out
}
