// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What an edited node keeps of the stored node it continues (rules.md, "Edited"): the stored type and attrs the
//! agent left as read back, and in a textblock the stored inline content outside the agent's change.
use super::inline;
use crate::model::Node;
use crate::schema::schema;
use serde_json::{Map, Value};

type Attrs = Map<String, Value>;

/// Settles `out` (built from the agent's `new`) against the `stored` node it continues and its read-back `canon`.
pub(super) fn settle(out: &mut Node, new: &Node, stored: &Node, canon: Option<&Node>) {
    let text = textlike(&new.kind);
    let Some(canon) = canon.filter(|c| c.kind == new.kind && textlike(&stored.kind) == text) else {
        return;
    };
    out.kind.clone_from(&stored.kind);
    out.attrs = attrs(&stored.attrs, &canon.attrs, &new.attrs);
    if text {
        out.content = inline::merge(&stored.content, &canon.content, &new.content);
    }
}

/// The stored attrs, except where the agent's read differs from the read-back: there the agent's value (or none).
pub(super) fn attrs(stored: &Attrs, canon: &Attrs, new: &Attrs) -> Attrs {
    let mut out = stored.clone();
    for k in canon
        .keys()
        .chain(new.keys())
        .filter(|k| canon.get(*k) != new.get(*k))
    {
        match new.get(k) {
            Some(v) => out.insert(k.clone(), v.clone()),
            None => out.remove(k),
        };
    }
    out
}

/// A node whose children are inline content (or code text).
pub(super) fn textlike(kind: &str) -> bool {
    schema()
        .node(kind)
        .is_some_and(|(_, s)| s.inline_content(schema()) || s.code)
}
