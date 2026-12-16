//! Canonical form shared by strict validation and lenient repair: mark order, merged text, embed providers.
use crate::model::{Mark, Node};
use crate::schema::Schema;
use crate::urls;
use serde_json::Value;

/// Sorts marks by schema rank (`ProseMirror` order); errors on duplicates and on mutually exclusive marks.
pub(crate) fn sort_marks(s: &Schema, marks: &mut [Mark]) -> Result<(), String> {
    marks.sort_by_key(|m| s.mark(&m.kind).map_or(usize::MAX, |(i, _)| i));
    for (i, a) in marks.iter().enumerate() {
        for b in marks.get(i + 1..).unwrap_or_default() {
            if excludes(s, a, b) {
                return Err(format!(
                    "marks `{}` and `{}` cannot be combined",
                    a.kind, b.kind
                ));
            }
        }
    }
    Ok(())
}

fn excludes(s: &Schema, a: &Mark, b: &Mark) -> bool {
    let (Some((ai, aspec)), Some((bi, bspec))) = (s.mark(&a.kind), s.mark(&b.kind)) else {
        return false;
    };
    aspec.excludes.contains(&bi) || bspec.excludes.contains(&ai)
}

/// Drops marks that would conflict with an earlier (higher-ranked) mark; keeps the first of each.
pub(crate) fn dedupe_marks(s: &Schema, marks: Vec<Mark>) -> Vec<Mark> {
    let mut sorted = marks;
    sorted.sort_by_key(|m| s.mark(&m.kind).map_or(usize::MAX, |(i, _)| i));
    let mut out: Vec<Mark> = Vec::with_capacity(sorted.len());
    for m in sorted {
        if !out.iter().any(|o| excludes(s, o, &m)) {
            out.push(m);
        }
    }
    out
}

/// Joins adjacent text nodes with identical marks and drops empty ones (`ProseMirror` `Fragment.fromArray`).
pub(crate) fn merge_text(nodes: Vec<Node>) -> Vec<Node> {
    let mut out: Vec<Node> = Vec::with_capacity(nodes.len());
    for n in nodes {
        if n.is_text() && n.text.as_deref().is_none_or(str::is_empty) {
            continue;
        }
        if let Some(prev) = out.last_mut()
            && prev.is_text()
            && n.is_text()
            && prev.marks == n.marks
        {
            let add = n.text.unwrap_or_default();
            prev.text.get_or_insert_with(String::new).push_str(&add);
            continue;
        }
        out.push(n);
    }
    out
}

/// Node-level consistency: an embed's provider follows its URL host; a foreign host loses the URL.
pub(crate) fn fixup(node: &mut Node) {
    if node.kind != "embed" {
        return;
    }
    let provider = node.attr_str("url").and_then(urls::embed_provider);
    match provider {
        Some(p) => {
            node.attrs
                .insert("provider".into(), Value::String(p.into()));
        }
        None => {
            node.attrs.insert("url".into(), Value::Null);
        }
    }
}

/// Applies `fixup` to a whole tree.
pub(crate) fn fixup_tree(node: &mut Node) {
    fixup(node);
    for c in &mut node.content {
        fixup_tree(c);
    }
}
