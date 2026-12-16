// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Block ops on the in-memory tree: locate by id (stored, then derived alias), check the parent still fits its
//! content expression, assign fresh ids to inserted blocks.
use super::{BlockOp, OpError};
use crate::attrs::{Check, check_given};
use crate::ids::IdFiller;
use crate::markdown;
use crate::model::{Node, SchemaError, SchemaErrorCode};
use crate::schema::{NodeSpec, schema};
use crate::validate;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

type Path = Vec<usize>;
/// Derived-id aliases, and the ids unread elements hold (new blocks never take them).
type Ids<'a> = (&'a HashMap<String, String>, &'a HashSet<String>);

/// Applies one op; returns the ids of the top-level blocks it inserted.
pub(super) fn apply(
    root: &mut Node,
    ids: Ids<'_>,
    op: &BlockOp,
    index: usize,
) -> Result<Vec<String>, OpError> {
    let (aliases, held) = ids;
    match op {
        BlockOp::Append { blocks, markdown } => {
            let at = root.content.len();
            insert(
                root,
                &[],
                at,
                &content(root, held, (blocks, markdown), index, None)?,
                index,
            )
        }
        BlockOp::InsertAfter {
            block_id,
            blocks,
            markdown,
        } => insert_near(root, ids, block_id, (blocks, markdown), 1, index),
        BlockOp::InsertBefore {
            block_id,
            blocks,
            markdown,
        } => insert_near(root, ids, block_id, (blocks, markdown), 0, index),
        BlockOp::Replace {
            block_id,
            blocks,
            markdown,
        } => replace(root, ids, block_id, (blocks, markdown), index),
        BlockOp::Delete { block_id } => delete(root, aliases, block_id, index).map(|()| Vec::new()),
        BlockOp::SetAttrs { block_id, attrs } => {
            set_attrs(root, aliases, block_id, attrs, index).map(|()| Vec::new())
        }
        BlockOp::ReplaceText {
            block_id,
            find,
            replace,
        } => replace_text(root, aliases, block_id, (find, replace), index),
    }
}

fn replace_text(
    root: &mut Node,
    aliases: &HashMap<String, String>,
    id: &str,
    fr: (&str, &str),
    index: usize,
) -> Result<Vec<String>, OpError> {
    let path = locate(root, aliases, id, index)?;
    let node = node_mut(root, &path).ok_or_else(|| vanished(id, index))?;
    super::replace_text::replace_first(node, fr.0, fr.1, (id, index)).map(|()| Vec::new())
}

type Source<'a> = (&'a Option<Vec<Value>>, &'a Option<String>);

#[expect(
    clippy::too_many_arguments,
    reason = "each argument is an independent input; a struct would only rename them"
)]
fn insert_near(
    root: &mut Node,
    (aliases, held): Ids<'_>,
    id: &str,
    src: Source<'_>,
    after: usize,
    index: usize,
) -> Result<Vec<String>, OpError> {
    let path = locate(root, aliases, id, index)?;
    let (parent, at) = split(&path);
    let blocks = content(root, held, src, index, None)?;
    insert(root, parent, at + after, &blocks, index)
}

fn replace(
    root: &mut Node,
    (aliases, held): Ids<'_>,
    id: &str,
    src: Source<'_>,
    index: usize,
) -> Result<Vec<String>, OpError> {
    let path = locate(root, aliases, id, index)?;
    let (parent, at) = split(&path);
    let Some(old) = node_mut(root, parent).map(|p| p.content.remove(at)) else {
        return Err(not_found(root, id, index));
    };
    let result = content(root, held, src, index, Some(&old))
        .and_then(|blocks| insert(root, parent, at, &blocks, index));
    if result.is_err()
        && let Some(p) = node_mut(root, parent)
    {
        p.content.insert(at.min(p.content.len()), old);
    }
    result
}

flag! {
    /// What the op's new blocks came as.
    enum Given { Markdown, Json }
}

/// A replacement of the same kind keeps the old block's id (deep links, comments) unless JSON gave its own.
fn inherit_id(blocks: &mut [Node], old: &Node, from_markdown: Given) {
    let Some(first) = blocks.first_mut() else {
        return;
    };
    if first.kind == old.kind
        && (from_markdown == Given::Markdown || first.block_id().is_none())
        && let Some(id) = old.block_id()
    {
        first
            .attrs
            .insert("blockId".into(), Value::String(id.to_string()));
    }
}

fn delete(
    root: &mut Node,
    aliases: &HashMap<String, String>,
    id: &str,
    index: usize,
) -> Result<(), OpError> {
    let path = locate(root, aliases, id, index)?;
    let (parent_path, at) = split(&path);
    let Some(parent) = node_mut(root, parent_path) else {
        return Err(not_found(root, id, index));
    };
    let removed = parent.content.remove(at);
    if fits(parent) {
        return Ok(());
    }
    if parent_path.is_empty() && parent.content.is_empty() {
        parent
            .content
            .push(Node::element("paragraph", Map::new(), Vec::new()));
        return Ok(());
    }
    parent.content.insert(at, removed);
    let owner = parent.block_id().map_or_else(
        || format!("its `{}`", parent.kind),
        |b| format!("its `{}` (block `{b}`)", parent.kind),
    );
    Err(OpError::NotAllowed {
        index,
        message: format!(
            "deleting `{id}` would leave {owner} invalid: delete or replace the parent instead"
        ),
    })
}

fn set_attrs(
    root: &mut Node,
    aliases: &HashMap<String, String>,
    id: &str,
    attrs: &Map<String, Value>,
    index: usize,
) -> Result<(), OpError> {
    let path = locate(root, aliases, id, index)?;
    let node = node_mut(root, &path).ok_or_else(|| vanished(id, index))?;
    let Some((_, spec)) = schema().node(&node.kind) else {
        return Err(not_found(root, id, index));
    };
    for (k, v) in attrs {
        let value = given_value(spec, k, v, index)?;
        node.attrs.insert(k.clone(), value);
    }
    match spec.missing_required(&node.attrs) {
        Some(a) => Err(invalid(
            index,
            SchemaErrorCode::MissingAttr,
            format!("{} is required", a.needed()),
        )),
        None => Ok(()),
    }
}

/// One value an op sets: an attr of the node other than `blockId`, in its stored form, passing its rule.
fn given_value(spec: &NodeSpec, k: &str, v: &Value, index: usize) -> Result<Value, OpError> {
    if k == "blockId" {
        return Err(OpError::NotAllowed {
            index,
            message: "blockId cannot be changed".into(),
        });
    }
    let Some(aspec) = spec.attr(k) else {
        return Err(invalid(
            index,
            SchemaErrorCode::UnknownAttr,
            format!("`{}` has no attr `{k}`", spec.name),
        ));
    };
    match check_given(aspec, v.clone()) {
        Check::Ok(v) | Check::Sanitized(v) => Ok(v),
        Check::Bad(why) => Err(invalid(index, SchemaErrorCode::BadAttr, why)),
    }
}

/// The new blocks of an op, validated strictly, with ids unique against the whole document.
fn content(
    root: &Node,
    held: &HashSet<String>,
    src: Source<'_>,
    index: usize,
    inherit: Option<&Node>,
) -> Result<Vec<Node>, OpError> {
    let mut nodes = match src {
        (Some(b), None) => validate::validate_blocks(b.clone(), &format!("/ops/{index}/blocks"))
            .map_err(|e| OpError::InvalidContent { index, error: e })?,
        (None, Some(md)) => markdown::from_markdown(md).into_node().content,
        _ => {
            return Err(OpError::NotAllowed {
                index,
                message: "give exactly one of `blocks` or `markdown`".into(),
            });
        }
    };
    if let Some(old) = inherit {
        inherit_id(&mut nodes, old, Given::from(src.1.is_some()));
    }
    let mut filler = IdFiller::with_existing(all_ids(root).into_iter().chain(held.iter().cloned()));
    for n in &mut nodes {
        filler.fill(schema(), n);
    }
    Ok(nodes)
}

/// Inserts `blocks` into the node at `parent` at position `at`; unwraps one container level if that fits instead.
fn insert(
    root: &mut Node,
    parent: &[usize],
    at: usize,
    blocks: &[Node],
    index: usize,
) -> Result<Vec<String>, OpError> {
    let Some(p) = node_mut(root, parent) else {
        return Err(OpError::NotAllowed {
            index,
            message: "parent vanished".into(),
        });
    };
    let at = at.min(p.content.len());
    for candidate in [
        blocks.to_vec(),
        blocks.iter().flat_map(|b| b.content.clone()).collect(),
    ] {
        let mut trial = p.content.clone();
        trial.splice(at..at, candidate.iter().cloned());
        if !candidate.is_empty() && fits_children(&p.kind, &trial) {
            let ids = candidate
                .iter()
                .filter_map(|b| b.block_id().map(String::from))
                .collect();
            p.content = trial;
            return Ok(ids);
        }
    }
    let kinds: Vec<&str> = blocks.iter().map(|b| b.kind.as_str()).collect();
    Err(OpError::NotAllowed {
        index,
        message: format!("[{}] cannot go inside `{}` there", kinds.join(", "), p.kind),
    })
}

fn fits(node: &Node) -> bool {
    fits_children(&node.kind, &node.content)
}

fn fits_children(kind: &str, children: &[Node]) -> bool {
    let s = schema();
    let Some((_, spec)) = s.node(kind) else {
        return false;
    };
    let Some(expr) = &spec.content else {
        return children.is_empty();
    };
    let types: Option<Vec<usize>> = children
        .iter()
        .map(|c| s.node(&c.kind).map(|(i, _)| i))
        .collect();
    types.is_some_and(|t| expr.matches(&t))
}

/// Path to the block with `id`: its own id first, then a derived-id alias.
fn locate(
    root: &Node,
    aliases: &HashMap<String, String>,
    id: &str,
    index: usize,
) -> Result<Path, OpError> {
    let found = find(root, id).or_else(|| aliases.get(id).and_then(|real| find(root, real)));
    found
        .filter(|p| !p.is_empty())
        .ok_or_else(|| not_found(root, id, index))
}

fn find(node: &Node, id: &str) -> Option<Path> {
    if node.block_id() == Some(id) {
        return Some(Vec::new());
    }
    node.content.iter().enumerate().find_map(|(i, c)| {
        let mut p = find(c, id)?;
        p.insert(0, i);
        Some(p)
    })
}

fn split(path: &[usize]) -> (&[usize], usize) {
    match path.split_last() {
        Some((last, parent)) => (parent, *last),
        None => (&[], 0),
    }
}

fn node_mut<'a>(root: &'a mut Node, path: &[usize]) -> Option<&'a mut Node> {
    path.iter().try_fold(root, |n, &i| n.content.get_mut(i))
}

fn all_ids(node: &Node) -> Vec<String> {
    let mut out: Vec<String> = node.block_id().map(String::from).into_iter().collect();
    for c in &node.content {
        out.extend(all_ids(c));
    }
    out
}

/// At most this many ids are compared for the "nearest ids" hint (a failing op stays cheap on huge pages).
const NEAREST_SCAN: usize = 50_000;

fn not_found(root: &Node, id: &str, index: usize) -> OpError {
    let near = |x: &&String| x.len().abs_diff(id.len()) <= 3;
    let mut ids: Vec<(usize, String)> = all_ids(root)
        .into_iter()
        .filter(|x| near(&x))
        .take(NEAREST_SCAN)
        .map(|x| (distance(&x, id), x))
        .collect();
    ids.retain(|(d, _)| *d <= 3);
    ids.sort();
    let nearest = ids.into_iter().take(5).map(|(_, x)| x).collect();
    OpError::BlockNotFound {
        index,
        block_id: id.to_string(),
        nearest,
    }
}

fn vanished(id: &str, index: usize) -> OpError {
    OpError::BlockNotFound {
        index,
        block_id: id.to_string(),
        nearest: Vec::new(),
    }
}

fn invalid(index: usize, code: SchemaErrorCode, message: String) -> OpError {
    OpError::InvalidContent {
        index,
        error: SchemaError::new(code, &format!("/ops/{index}/attrs"), message),
    }
}

/// Levenshtein distance on bytes (ids are ASCII), capped for long inputs.
fn distance(a: &str, b: &str) -> usize {
    let (a, b) = (
        a.as_bytes().get(..a.len().min(64)).unwrap_or_default(),
        b.as_bytes().get(..b.len().min(64)).unwrap_or_default(),
    );
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut cur = vec![i + 1];
        let mut left = i + 1;
        for ((cb, &diag), &up) in b.iter().zip(&prev).zip(prev.iter().skip(1)) {
            left = (diag + usize::from(ca != cb)).min(up + 1).min(left + 1);
            cur.push(left);
        }
        prev = cur;
    }
    prev.last().copied().unwrap_or(0)
}
