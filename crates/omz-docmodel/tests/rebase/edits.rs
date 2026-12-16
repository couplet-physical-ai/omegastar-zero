// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Block edits by id on a plain node tree: the model both sides' changes are made with, applied to the base for
//! mine and current, and to current for the expected rebase result.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
use omz_docmodel::{Doc, Node, validate};
use serde_json::{Value, json};

#[derive(Clone, Debug)]
pub(crate) enum Op {
    /// A textblock's whole text, or a table's first cell paragraph.
    Text {
        id: String,
        text: String,
    },
    Attr {
        id: String,
        key: String,
        value: Value,
    },
    Delete {
        id: String,
    },
    /// Into `parent` (`None`: the page) after the child `after` (`None`: first).
    Insert {
        parent: Option<String>,
        after: Option<String>,
        node: Node,
    },
    Move {
        id: String,
        parent: Option<String>,
        after: Option<String>,
    },
}

pub(crate) fn path_of(n: &Node, id: &str) -> Option<Vec<usize>> {
    for (i, c) in n.content.iter().enumerate() {
        if c.block_id() == Some(id) {
            return Some(vec![i]);
        }
        if let Some(mut p) = path_of(c, id) {
            p.insert(0, i);
            return Some(p);
        }
    }
    None
}

pub(crate) fn at_mut<'a>(n: &'a mut Node, path: &[usize]) -> Option<&'a mut Node> {
    match path.split_first() {
        None => Some(n),
        Some((i, rest)) => at_mut(n.content.get_mut(*i)?, rest),
    }
}

fn find_mut<'a>(root: &'a mut Node, id: Option<&str>) -> Option<&'a mut Node> {
    match id {
        None => Some(root),
        Some(id) => {
            let p = path_of(root, id)?;
            at_mut(root, &p)
        }
    }
}

fn remove(root: &mut Node, id: &str) -> Option<Node> {
    let mut p = path_of(root, id)?;
    let last = p.pop()?;
    let parent = at_mut(root, &p)?;
    (last < parent.content.len()).then(|| parent.content.remove(last))
}

fn insert(root: &mut Node, parent: Option<&str>, after: Option<&str>, node: Node) -> Option<()> {
    let p = find_mut(root, parent)?;
    let at = match after {
        None => 0,
        Some(a) => p.content.iter().position(|c| c.block_id() == Some(a))? + 1,
    };
    p.content.insert(at, node);
    Some(())
}

fn first_paragraph(n: &mut Node) -> Option<&mut Node> {
    if n.kind == "paragraph" {
        return Some(n);
    }
    n.content.iter_mut().find_map(first_paragraph)
}

fn set_text(n: &mut Node, text: &str) -> Option<()> {
    let target = if n.kind == "table" {
        first_paragraph(n)?
    } else {
        n
    };
    target.content = vec![Node::text(text, Vec::new())];
    Some(())
}

/// Applies `op`; `None` when an id or anchor it names is missing (a generator bug).
pub(crate) fn apply(root: &mut Node, op: &Op) -> Option<()> {
    match op {
        Op::Text { id, text } => set_text(find_mut(root, Some(id))?, text),
        Op::Attr { id, key, value } => {
            find_mut(root, Some(id))?
                .attrs
                .insert(key.clone(), value.clone());
            Some(())
        }
        Op::Delete { id } => remove(root, id).map(|_| ()),
        Op::Insert {
            parent,
            after,
            node,
        } => insert(root, parent.as_deref(), after.as_deref(), node.clone()),
        Op::Move { id, parent, after } => {
            let n = remove(root, id)?;
            insert(root, parent.as_deref(), after.as_deref(), n)
        }
    }
}

/// `doc` with `ops` applied in order, validated strictly (so a generator slip fails loudly).
pub(crate) fn edited(doc: &Doc, ops: &[Op]) -> Result<Doc, String> {
    let mut root = doc.root().clone();
    for op in ops {
        apply(&mut root, op).ok_or_else(|| format!("op does not apply: {op:?}"))?;
    }
    let json = serde_json::to_value(&root).map_err(|e| e.to_string())?;
    let out = validate(json).map_err(|e| format!("edited doc invalid: {e}"))?;
    if out.root() != &root {
        return Err("validate changed the edited doc".into());
    }
    Ok(out)
}

pub(crate) fn para(id: &str, text: &str) -> Node {
    let v = json!({"type": "paragraph", "attrs": {"blockId": id, "textAlign": null, "indent": 0},
        "content": [{"type": "text", "text": text}]});
    serde_json::from_value(v).unwrap_or_default()
}

/// A new child for a parent of `kind`: an item of the list's kind, else a paragraph.
pub(crate) fn new_child(kind: &str, id: &str, text: &str) -> Node {
    let wrap = |item: &str, attrs: Value| {
        let mut n: Node =
            serde_json::from_value(json!({"type": item, "attrs": attrs})).unwrap_or_default();
        n.content.push(para(&format!("{id}p"), text));
        n
    };
    match kind {
        "bulletList" | "orderedList" => wrap("listItem", json!({"blockId": id})),
        "taskList" => wrap("taskItem", json!({"blockId": id, "checked": false})),
        "decisionList" => {
            let v = json!({"type": "decisionItem", "attrs": {"blockId": id, "state": "decided"},
                "content": [{"type": "text", "text": text}]});
            serde_json::from_value(v).unwrap_or_default()
        }
        _ => para(id, text),
    }
}
