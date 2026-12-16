//! Random block ops of every kind against a document, and the check that an applied batch did what each op said.
use super::generate::{Gen, Rng};
use omz_docmodel::{Applied, BlockOp, Doc, Node};
use serde_json::{Map, Value, json};

/// A block of the document: id, type, depth (doc = 1) and its first text, if any.
struct Target {
    id: String,
    kind: String,
    depth: usize,
    text: Option<String>,
}

fn targets(n: &Node, depth: usize, out: &mut Vec<Target>) {
    if let Some(id) = n.block_id() {
        let text = n
            .content
            .iter()
            .find_map(|c| c.text.clone())
            .or_else(|| first_text(n));
        out.push(Target {
            id: id.to_string(),
            kind: n.kind.clone(),
            depth,
            text,
        });
    }
    for c in &n.content {
        targets(c, depth + 1, out);
    }
}

fn first_text(n: &Node) -> Option<String> {
    n.content
        .iter()
        .find_map(|c| c.text.clone().or_else(|| first_text(c)))
}

/// One to three ops, each of a random kind, on random blocks at any depth.
pub(crate) fn random_ops(doc: &Doc, rng: &mut Rng) -> Vec<BlockOp> {
    let mut all = Vec::new();
    for b in doc.blocks() {
        targets(b, 2, &mut all);
    }
    let n = 1 + rng.below(3);
    let ops: Vec<Value> = (0..n).filter_map(|_| op(&all, rng)).collect();
    serde_json::from_value(Value::Array(ops)).unwrap_or_default()
}

fn op(all: &[Target], rng: &mut Rng) -> Option<Value> {
    let t = all.get(rng.below(all.len()))?;
    let id = t.id.clone();
    Some(match rng.below(9) {
        0 | 1 => replace_text(t, rng)?,
        2 => json!({"op": "replace", "block_id": id, "blocks": new_blocks(t.depth, rng)}),
        3 => json!({"op": "replace", "block_id": id, "markdown": markdown(rng)}),
        4 => json!({"op": "delete", "block_id": id}),
        5 => json!({"op": "insert_after", "block_id": id, "blocks": new_blocks(t.depth, rng)}),
        6 => json!({"op": "insert_before", "block_id": id, "markdown": markdown(rng)}),
        7 => json!({"op": "append", "blocks": new_blocks(2, rng)}),
        _ => json!({"op": "set_attrs", "block_id": id, "attrs": attrs_for(&t.kind)}),
    })
}

/// `find` is a piece of the block's first text, so it occurs (maybe earlier, as the model also finds it).
fn replace_text(t: &Target, rng: &mut Rng) -> Option<Value> {
    let text = t.text.as_ref()?;
    let chars: Vec<char> = text.chars().collect();
    let from = rng.below(chars.len());
    let len = 1 + rng.below((chars.len() - from).min(6));
    let find: String = chars.get(from..from + len)?.iter().collect();
    let replace = ["", "X", "new words", "日本", "😀!"][rng.below(5)];
    Some(json!({"op": "replace_text", "block_id": t.id, "find": find, "replace": replace}))
}

/// New JSON blocks fitting at `depth`; some without ids (filled on insert).
fn new_blocks(depth: usize, rng: &mut Rng) -> Vec<Value> {
    let mut g = Gen::new(rng.next(), 'n');
    g.budget = 2;
    let n = 1 + rng.below(2);
    let mut out: Vec<Value> = (0..n).map(|_| g.block(depth.min(40))).collect();
    if rng.chance(30)
        && let Some(a) = out
            .first_mut()
            .and_then(|b| b.get_mut("attrs"))
            .and_then(Value::as_object_mut)
    {
        a.remove("blockId");
    }
    out
}

fn markdown(rng: &mut Rng) -> &'static str {
    [
        "new *para* text",
        "- item\n  - nested\n",
        "> quoted\n",
        "## Title",
        "a\n\nb",
    ][rng.below(5)]
}

const ATTRS: [(&str, &str); 11] = [
    ("paragraph", r#"{"textAlign": "center", "indent": 2}"#),
    ("heading", r#"{"level": 3}"#),
    ("orderedList", r#"{"start": 5}"#),
    ("taskItem", r#"{"checked": true}"#),
    ("decisionItem", r#"{"state": "undecided"}"#),
    ("codeBlock", r#"{"language": "rust"}"#),
    ("panel", r#"{"kind": "warning"}"#),
    ("expand", r#"{"title": "More"}"#),
    ("table", r#"{"numbered": true}"#),
    ("file", r#"{"size": 9007199254740991}"#),
    ("toc", r#"{"maxLevel": 5}"#),
];

fn attrs_for(kind: &str) -> Value {
    let src = ATTRS
        .iter()
        .find(|(k, _)| *k == kind)
        .map_or("{}", |(_, v)| v);
    serde_json::from_str(src).unwrap_or_default()
}

/// An applied batch did what each op said (ops whose block a later op touches are not checked).
pub(crate) fn check_applied(
    before: &Doc,
    after: &Doc,
    ops: &[BlockOp],
    applied: &Applied,
) -> Result<(), String> {
    for (i, op) in ops.iter().enumerate() {
        let later = &ops[i + 1..];
        if later
            .iter()
            .any(|o| target(o).is_some() || matches!(o, BlockOp::Append { .. }))
        {
            continue;
        }
        check_one(before, after, op).map_err(|e| format!("op {i} {op:?}: {e}"))?;
    }
    if let Some(id) = applied
        .block_ids
        .iter()
        .find(|id| after.find_block(id).is_none())
    {
        let removed = ops
            .iter()
            .any(|o| matches!(o, BlockOp::Delete { .. } | BlockOp::Replace { .. }));
        if !removed {
            return Err(format!(
                "Applied reports block `{id}` but the document has none"
            ));
        }
    }
    Ok(())
}

fn target(op: &BlockOp) -> Option<&str> {
    match op {
        BlockOp::Append { .. } => None,
        BlockOp::InsertAfter { block_id, .. }
        | BlockOp::InsertBefore { block_id, .. }
        | BlockOp::Replace { block_id, .. }
        | BlockOp::Delete { block_id }
        | BlockOp::SetAttrs { block_id, .. }
        | BlockOp::ReplaceText { block_id, .. } => Some(block_id),
    }
}

fn check_one(before: &Doc, after: &Doc, op: &BlockOp) -> Result<(), String> {
    match op {
        BlockOp::Delete { block_id } if after.find_block(block_id).is_some() => {
            Err("the block is still there".into())
        }
        BlockOp::SetAttrs { block_id, attrs } => has_attrs(after.find_block(block_id), attrs),
        BlockOp::ReplaceText {
            block_id,
            find,
            replace,
        } if find != replace => {
            let (b, a) = (before.find_block(block_id), after.find_block(block_id));
            if b.map(Node::plain_text) == a.map(Node::plain_text) {
                return Err("the text did not change".into());
            }
            Ok(())
        }
        BlockOp::Append { .. }
        | BlockOp::InsertAfter { .. }
        | BlockOp::InsertBefore { .. }
        | BlockOp::Replace { .. }
        | BlockOp::Delete { .. }
        | BlockOp::ReplaceText { .. } => Ok(()),
    }
}

fn has_attrs(n: Option<&Node>, want: &Map<String, Value>) -> Result<(), String> {
    let n = n.ok_or("the block is gone")?;
    match want.iter().find(|(k, v)| n.attrs.get(*k) != Some(*v)) {
        Some((k, _)) => Err(format!("attr `{k}` was not set")),
        None => Ok(()),
    }
}
