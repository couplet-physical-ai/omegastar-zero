//! Structural edits around unread content (rule 1): list items and table rows reordered or removed, column counts
//! changed, holders retyped and moved, through whole-document writes (JSON, markdown, HTML) and block ops.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::generate::Rng;
use super::oracle::after_write;
use super::unread::{Page, md, ops_case, page};
use omz_docmodel::{
    BlockOp, Doc, HtmlOpts, Node, from_html_onto, from_markdown_onto, repair, to_html, validate,
    write_y,
};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::mem;
use yrs::Transact;

pub(crate) const EDITS: usize = 4;

proptest! {
    #![proptest_config(ProptestConfig { cases: super::cases(192), failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn holders_survive_structural_edits(seed in any::<u64>(), edit in 0..EDITS) {
        if let Err(e) = run(seed, edit) {
            prop_assert!(false, "{}", e);
        }
    }

    #[test]
    fn saving_the_read_changes_nothing(seed in any::<u64>()) {
        if let Err(e) = super::regress_holder::saving_the_read(seed) {
            prop_assert!(false, "{}", e);
        }
    }
}

/// A node of the document: child indices from the root, type, id, and how many children it has.
struct At {
    path: Vec<usize>,
    kind: String,
    id: Option<String>,
    kids: usize,
}

const RETYPE: [(&str, &str); 7] = [
    ("blockquote", "panel"),
    ("panel", "blockquote"),
    ("expand", "blockquote"),
    ("bulletList", "orderedList"),
    ("orderedList", "bulletList"),
    ("paragraph", "heading"),
    ("heading", "paragraph"),
];
const INTO: [&str; 7] = [
    "blockquote",
    "panel",
    "expand",
    "column",
    "tableCell",
    "tableHeader",
    "doc",
];

pub(crate) fn run(seed: u64, edit: usize) -> Result<(), String> {
    let pg = page(seed, 0x5eed_cafe)?;
    let mut rng = Rng::new(seed ^ 0xfeed);
    let tag = format!("seed {seed} structural edit {edit}");
    if edit == 0 {
        return by_id(&pg, &mut rng).map_err(|e| format!("{tag}: {e}"));
    }
    let edited = reshape(&pg.read.doc, &pg.holders(), &mut rng);
    let next = match edit {
        1 => edited,
        2 => from_markdown_onto(&pg.read.doc, &md(&edited)),
        _ => from_html_onto(&pg.read.doc, &to_html(&edited, &HtmlOpts::default())),
    };
    write_y(&mut pg.y.transact_mut(), &pg.f, &next);
    after_write(&pg, &next, &HashSet::new()).map_err(|e| format!("{tag}: {e}"))
}

/// One structural edit of the whole document (as a whole-document write would carry it).
fn reshape(doc: &Doc, holders: &HashSet<String>, rng: &mut Rng) -> Doc {
    let mut v = doc.to_json();
    let all = nodes(&v);
    match rng.below(6) {
        0 => reorder(&mut v, pick(&all, holders, rng, |a| a.kids > 1)),
        1 => remove(&mut v, pick(&all, holders, rng, |a| a.kids > 1), rng),
        2 => columns(
            &mut v,
            pick(&all, holders, rng, |a| {
                a.kind == "table" || a.kind == "columns"
            }),
            rng,
        ),
        3 => retype(
            &mut v,
            pick(&all, holders, rng, |a| retyped(&a.kind).is_some()),
        ),
        _ => move_block(&mut v, &all, pick(&all, holders, rng, movable), rng),
    }
    finish(v)
}

fn finish(v: Value) -> Doc {
    validate(v.clone())
        .unwrap_or_else(|_| repair(serde_json::from_value::<Node>(v).unwrap_or_default()))
}

/// Block ops with a known verdict: retype, move, drop or reorder holders (refused), delete or same-type replace.
fn by_id(pg: &Page, rng: &mut Rng) -> Result<(), String> {
    let holders = pg.holders();
    let v = pg.read.doc.to_json();
    let all = nodes(&v);
    let t = pick(&all, &holders, rng, |a| {
        a.id.is_some() && !a.path.is_empty()
    });
    let (Some(t), Some(id)) = (t, t.and_then(|t| t.id.clone())) else {
        return Ok(());
    };
    let held = holders.contains(&id);
    let parent = all
        .iter()
        .find(|a| a.path.as_slice() == &t.path[..t.path.len() - 1] && a.id.is_some());
    let (ops, refuse) = match (rng.below(6), parent) {
        (0, _) => {
            let retyped_t = retype_json(node(&v, &t.path));
            (
                json!([{"op": "replace", "block_id": id, "blocks": [retyped_t]}]),
                held && retyped(&t.kind).is_some(),
            )
        }
        (1, Some(p)) => (moved(&v, p, t), held),
        (2, Some(p)) => (
            json!([{"op": "replace", "block_id": p.id, "blocks": [without(&v, p, t)]}]),
            held,
        ),
        (3, Some(p)) => (
            json!([{"op": "replace", "block_id": p.id, "blocks": [reversed(&v, p)]}]),
            held_kids(&v, p, &holders) > 1,
        ),
        (4, _) => (json!([{"op": "delete", "block_id": id}]), false),
        _ => (
            json!([{"op": "replace", "block_id": id, "blocks": [touched(node(&v, &t.path))]}]),
            false,
        ),
    };
    let ops: Vec<BlockOp> = serde_json::from_value(ops).map_err(|e| e.to_string())?;
    ops_case(pg, &ops, refuse)
}

/// The parent without `t`, then `t` inserted after the parent (it keeps its id: a move).
fn moved(v: &Value, p: &At, t: &At) -> Value {
    let pid = p.id.clone().unwrap_or_default();
    json!([{"op": "replace", "block_id": pid, "blocks": [without(v, p, t)]},
        {"op": "insert_after", "block_id": pid, "blocks": [node(v, &t.path)]}])
}

fn without(v: &Value, p: &At, t: &At) -> Value {
    let mut out = node(v, &p.path);
    let at = t.path.last().copied().unwrap_or(0);
    if let Some(kids) = kids_mut(&mut out).filter(|k| at < k.len()) {
        kids.remove(at);
    }
    out
}

fn reversed(v: &Value, p: &At) -> Value {
    let mut out = node(v, &p.path);
    while let Some(k) = kids_mut(&mut out) {
        k.reverse();
    }
    out
}

fn held_kids(v: &Value, p: &At, holders: &HashSet<String>) -> usize {
    let kids = node(v, &p.path)["content"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    kids.iter()
        .filter(|k| {
            k["attrs"]["blockId"]
                .as_str()
                .is_some_and(|id| holders.contains(id))
        })
        .count()
}

fn touched(mut n: Value) -> Value {
    let s = n.to_string();
    if let Some(w) = ["alpha", "beta", "gamma", "omega"]
        .iter()
        .find(|w| s.contains(*w))
    {
        n = serde_json::from_str(&s.replacen(w, "edited", 1)).unwrap_or(n);
    }
    n
}

/// Every node under the root (the root's path is empty), in document order.
fn nodes(v: &Value) -> Vec<At> {
    fn walk(v: &Value, path: Vec<usize>, out: &mut Vec<At>) {
        let kids = v["content"].as_array().map_or(&[][..], Vec::as_slice);
        let id = v["attrs"]["blockId"].as_str().map(String::from);
        let kind = v["type"].as_str().unwrap_or_default().to_string();
        out.push(At {
            path: path.clone(),
            kind,
            id,
            kids: kids.len(),
        });
        for (i, k) in kids.iter().enumerate().filter(|(_, k)| k["type"] != "text") {
            walk(k, [path.as_slice(), &[i]].concat(), out);
        }
    }
    let mut out = Vec::new();
    walk(v, Vec::new(), &mut out);
    out
}

/// A node `ok` accepts, a holder six times in ten when one is.
fn pick<'a>(
    all: &'a [At],
    holders: &HashSet<String>,
    rng: &mut Rng,
    ok: impl Fn(&At) -> bool,
) -> Option<&'a At> {
    let pool: Vec<&At> = all.iter().filter(|a| ok(a)).collect();
    let held: Vec<&At> = pool
        .iter()
        .copied()
        .filter(|a| a.id.as_ref().is_some_and(|id| holders.contains(id)))
        .collect();
    let from = if !held.is_empty() && rng.chance(60) {
        held
    } else {
        pool
    };
    from.get(rng.below(from.len())).copied()
}

fn node(v: &Value, path: &[usize]) -> Value {
    path.iter().fold(v, |n, &i| &n["content"][i]).clone()
}

fn node_mut<'a>(v: &'a mut Value, path: &[usize]) -> &'a mut Value {
    path.iter().fold(v, |n, &i| &mut n["content"][i])
}

fn reorder(v: &mut Value, at: Option<&At>) {
    let Some(at) = at else { return };
    while let Some(k) = kids_mut(node_mut(v, &at.path)) {
        k.reverse();
    }
}

fn remove(v: &mut Value, at: Option<&At>, rng: &mut Rng) {
    let Some(at) = at else { return };
    let i = rng.below(at.kids);
    if let Some(kids) = kids_mut(node_mut(v, &at.path)).filter(|k| i < k.len()) {
        kids.remove(i);
    }
}

/// A column more or fewer: a cell added to or the first cell taken from every row; a column for `columns`.
fn columns(v: &mut Value, at: Option<&At>, rng: &mut Rng) {
    let Some(at) = at else { return };
    let grow = rng.chance(50);
    let Some(kids) = kids_mut(node_mut(v, &at.path)) else {
        return;
    };
    if at.kind == "columns" {
        let col = json!({"type": "column", "content": [{"type": "paragraph"}]});
        resize(kids, grow, col, 2);
        return;
    }
    let text = json!([{"type": "text", "text": "new cell"}]);
    let cell = json!({"type": "tableCell", "content": [{"type": "paragraph", "content": text}]});
    for row in kids.iter_mut() {
        if let Some(cells) = kids_mut(row) {
            resize(cells, grow, cell.clone(), 1);
        }
    }
}

/// One more `item` (at most three for columns), or the first one less when more than `min` remain.
fn resize(kids: &mut Vec<Value>, grow: bool, item: Value, min: usize) {
    if grow && (min == 1 || kids.len() < 3) {
        kids.push(item);
    } else if kids.len() > min {
        kids.remove(0);
    }
}

fn retyped(kind: &str) -> Option<&'static str> {
    RETYPE.iter().find(|(a, _)| *a == kind).map(|(_, b)| *b)
}

fn retype_json(mut n: Value) -> Value {
    let Some(to) = n["type"].as_str().and_then(retyped) else {
        return n;
    };
    n["type"] = json!(to);
    let id = n["attrs"]["blockId"].clone();
    n["attrs"] = match to {
        "panel" => json!({"blockId": id, "kind": "info"}),
        "heading" => json!({"blockId": id, "level": 2}),
        _ => json!({"blockId": id}),
    };
    n
}

fn retype(v: &mut Value, at: Option<&At>) {
    let Some(at) = at else { return };
    let n = node_mut(v, &at.path);
    *n = retype_json(n.clone());
}

fn movable(a: &At) -> bool {
    !a.path.is_empty()
        && !matches!(
            a.kind.as_str(),
            "listItem"
                | "taskItem"
                | "decisionItem"
                | "tableRow"
                | "tableCell"
                | "tableHeader"
                | "column"
                | "columns"
        )
}

/// Takes a block out of its parent and puts it into another container (or the page), never into itself.
fn move_block(v: &mut Value, all: &[At], at: Option<&At>, rng: &mut Rng) {
    let Some(at) = at else { return };
    let to: Vec<&At> = all
        .iter()
        .filter(|a| INTO.contains(&a.kind.as_str()) && !a.path.starts_with(&at.path))
        .collect();
    let Some(dest) = to.get(rng.below(to.len())) else {
        return;
    };
    let block = mem::take(node_mut(v, &at.path));
    if let Some(kids) = kids_mut(node_mut(v, &dest.path)) {
        let k = rng.below(kids.len() + 1);
        kids.insert(k, block);
    }
    drop_nulls(v);
}

fn drop_nulls(v: &mut Value) {
    if let Some(kids) = kids_mut(v) {
        kids.retain(|k| !k.is_null());
        kids.iter_mut().for_each(drop_nulls);
    }
}

fn kids_mut(v: &mut Value) -> Option<&mut Vec<Value>> {
    v.get_mut("content").and_then(Value::as_array_mut)
}
