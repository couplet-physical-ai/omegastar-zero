// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Schema nodes from directives, block-id comments, list items and table rows.
use super::super::syntax::{Carrier, Dir};
use crate::attrs;
use crate::model::Node;
use crate::repair::clean_attrs;
use crate::schema::{AttrSpec, AttrType, schema};
use crate::urls;
use serde_json::{Map, Value};

/// Attrs markdown cannot show, carried by the block-id comment (`align` is `textAlign`).
const HIDDEN: &[(&str, &[&str])] = &[
    ("paragraph", &["textAlign", "indent"]),
    ("heading", &["textAlign", "indent"]),
    ("codeBlock", &["title", "wrap", "lineNumbers"]),
    ("table", &["numbered", "layout"]),
    ("orderedList", &["type"]),
];

/// Directive attribute names that differ from the schema attr.
const ALIASES: &[(&str, &str, &str)] = &[
    ("pageLink", "id", "pageId"),
    ("pageLink", "block", "targetBlockId"),
];

/// The attr a directive's `[label]` fills.
const LABELS: &[(&str, &str)] = &[
    ("mention", "label"),
    ("entityLink", "label"),
    ("status", "text"),
    ("emoji", "char"),
    ("date", "date"),
    ("math", "latex"),
];

pub(crate) fn hidden(kind: &str) -> &'static [&'static str] {
    HIDDEN
        .iter()
        .find(|(k, _)| *k == kind)
        .map_or(&[], |(_, a)| a)
}

pub(crate) fn label_attr(kind: &str) -> Option<&'static str> {
    LABELS.iter().find(|(k, _)| *k == kind).map(|(_, a)| *a)
}

/// The directive attribute name for schema attr `attr` of `kind`.
pub(crate) fn alias_out(kind: &str, attr: &str) -> &'static str {
    ALIASES
        .iter()
        .find(|(k, _, a)| *k == kind && *a == attr)
        .map_or("", |(_, d, _)| d)
}

fn alias_in<'a>(kind: &str, name: &'a str) -> &'a str {
    ALIASES
        .iter()
        .find(|(k, d, _)| *k == kind && *d == name)
        .map_or(name, |(_, _, a)| a)
}

/// A directive value as the attr's JSON type (`None` when it does not parse).
pub(super) fn typed(spec: &AttrSpec, v: &str) -> Option<Value> {
    match spec.kind {
        AttrType::Integer => v.parse::<i64>().ok().map(Value::from),
        AttrType::Number => v.parse::<i64>().ok().map(Value::from).or_else(|| {
            v.parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
        }),
        AttrType::Boolean => v.parse::<bool>().ok().map(Value::Bool),
        AttrType::IntegerArray => v
            .split(',')
            .map(|x| x.trim().parse::<i64>().ok().map(Value::from))
            .collect::<Option<_>>()
            .map(Value::Array),
        AttrType::Url => Some(Value::String(urls::as_written(v).to_string())),
        AttrType::String | AttrType::Enum | AttrType::Uuid | AttrType::Date => {
            Some(Value::String(v.to_string()))
        }
    }
}

/// A `::card`, `::embed` or `::image` whose URL the rule refuses (noted): a paragraph of its label or alt text,
/// else a placeholder naming at most the host; the URL never becomes text.
pub(super) fn refused_leaf(dir: &Dir, budget: &super::budget::Budget) -> Option<Node> {
    let (_, spec) = schema().node(dir.kind)?;
    let is_url = |k: &String| {
        spec.attr(alias_in(dir.kind, k))
            .is_some_and(|a| a.kind == AttrType::Url)
    };
    let url = dir
        .attrs
        .iter()
        .find(|(k, _)| is_url(k))
        .map(|(_, v)| urls::as_written(v))?;
    let what = match dir.kind {
        "image" => "image",
        "embed" => "embed",
        _ => "card",
    };
    let (owner, attr) = if what == "image" {
        ("image", "src")
    } else {
        ("linkCard", "url")
    };
    let fits = |o: &str, a: &str| attrs::url_ok_for(o, a, url);
    if url.is_empty() || fits(owner, attr) || fits(dir.kind, "url") {
        return None;
    }
    budget.refuse(what, url);
    Some(paragraph(vec![Node::text(
        &leaf_text(dir, what, url),
        Vec::new(),
    )]))
}

/// The label (or `alt`) a refused leaf leaves, else its placeholder.
fn leaf_text(dir: &Dir, what: &str, url: &str) -> String {
    let alt = dir
        .attrs
        .iter()
        .find(|(k, _)| k == "alt")
        .map(|(_, v)| v.clone());
    let own = dir
        .label
        .clone()
        .or(alt)
        .and_then(|t| urls::safe_title(&t, url));
    let placeholder = || {
        if what == "image" {
            urls::removed_image(url)
        } else {
            urls::removed_link(url)
        }
    };
    own.unwrap_or_else(placeholder)
}

/// The node a directive builds, with attrs cleaned; `None` when a required attr is missing or invalid.
pub(super) fn directive(dir: &Dir, content: Vec<Node>) -> Option<Node> {
    let (_, spec) = schema().node(dir.kind)?;
    let mut given = Map::new();
    for (k, v) in &dir.attrs {
        let name = alias_in(dir.kind, k);
        if let Some(a) = spec.attr(name).filter(|a| a.name != "blockId") {
            given.extend(typed(a, v).map(|val| (a.name.clone(), val)));
        }
    }
    if let (Some(label), Some(target)) = (&dir.label, label_attr(dir.kind)) {
        let empty_null = label.is_empty() && spec.attr(target).is_some_and(|a| a.nullable);
        given.insert(
            target.into(),
            if empty_null {
                Value::Null
            } else {
                Value::String(label.clone())
            },
        );
    }
    let attrs = clean_attrs(&spec.attrs, given);
    let node = Node {
        kind: dir.kind.to_string(),
        attrs,
        content,
        ..Node::default()
    };
    complete(&node).then_some(node)
}

/// Required attrs are set (embeds are left to repair, which turns foreign URLs into link cards).
fn complete(node: &Node) -> bool {
    let Some((_, spec)) = schema().node(&node.kind) else {
        return false;
    };
    let missing = |name: &str| node.attrs.get(name).is_none_or(Value::is_null);
    let required_ok = node.kind == "embed" || spec.missing_required(&node.attrs).is_none();
    required_ok && (node.kind != "emoji" || !missing("char") || !missing("name"))
}

/// Puts a block-id comment's first id and its hidden attrs on `node`.
pub(super) fn apply(node: &mut Node, c: &Carrier) {
    if let Some(id) = c.ids.first() {
        node.attrs
            .insert("blockId".into(), Value::String(id.clone()));
    }
    let Some((_, spec)) = schema().node(&node.kind) else {
        return;
    };
    for (k, v) in &c.attrs {
        let name = if k == "align" {
            "textAlign"
        } else {
            k.as_str()
        };
        let Some(a) = spec
            .attr(name)
            .filter(|a| hidden(&node.kind).contains(&a.name.as_str()))
        else {
            continue;
        };
        node.attrs
            .extend(typed(a, v).map(|val| (a.name.clone(), val)));
    }
}

/// The comment for a list item's first paragraph: ids after the item's own, all attrs.
pub(super) fn rest(c: &Carrier) -> Carrier {
    Carrier {
        ids: c.ids.iter().skip(1).cloned().collect(),
        attrs: c.attrs.clone(),
    }
}

pub(super) fn paragraph(content: Vec<Node>) -> Node {
    Node::element("paragraph", Map::new(), content)
}

/// A list item (task item when `task` is set) whose first child is a paragraph.
pub(super) fn item(mut blocks: Vec<Node>, task: Option<bool>, id: Option<String>) -> Node {
    if blocks.first().is_none_or(|b| b.kind != "paragraph") {
        blocks.insert(0, paragraph(Vec::new()));
    }
    let mut attrs = Map::new();
    attrs.extend(id.map(|i| ("blockId".to_string(), Value::String(i))));
    let kind = match task {
        Some(checked) => {
            attrs.insert("checked".into(), Value::Bool(checked));
            "taskItem"
        }
        None => "listItem",
    };
    Node::element(kind, attrs, blocks)
}

/// Splits items into lists: runs of task items become task lists, the rest keep the list's kind.
pub(super) fn lists(start: Option<u64>, items: Vec<Node>) -> Vec<Node> {
    let mut out: Vec<Node> = Vec::new();
    for (seen, it) in (0u64..).zip(items) {
        let it = if is_item(&it) {
            it
        } else {
            item(vec![it], None, None)
        };
        let kind = if it.kind == "taskItem" {
            "taskList"
        } else if start.is_some() {
            "orderedList"
        } else {
            "bulletList"
        };
        if out.last().is_none_or(|l| l.kind != kind) {
            let mut attrs = Map::new();
            if let (Some(s), "orderedList") = (start, kind) {
                attrs.insert("start".into(), Value::from(s.saturating_add(seen)));
            }
            out.push(Node::element(kind, attrs, Vec::new()));
        }
        if let Some(l) = out.last_mut() {
            l.content.push(it);
        }
    }
    out
}

fn is_item(n: &Node) -> bool {
    n.kind == "listItem" || n.kind == "taskItem"
}

/// The items of a `:::decisions` container: list items keep their state (`[ ]` = undecided), paragraphs are decided.
pub(super) fn decisions(blocks: Vec<Node>) -> Vec<Node> {
    let mut out = Vec::new();
    for b in blocks {
        if b.content.iter().any(is_item) {
            out.extend(b.content.into_iter().filter(is_item).map(decision));
        } else if !is_item(&b) {
            out.push(decision_of(None, Decision::Decided, b));
        }
    }
    out
}

fn decision(item: Node) -> Node {
    let decided = item.attrs.get("checked") != Some(&Value::Bool(false));
    let id = item.block_id().map(String::from);
    let first = item.content.into_iter().next().unwrap_or_default();
    decision_of(id, Decision::from(decided), first)
}

flag! {
    /// A decision item's state.
    enum Decision { Decided, Undecided }
}

fn decision_of(id: Option<String>, decided: Decision, block: Node) -> Node {
    let mut attrs = Map::new();
    attrs.extend(id.map(|i| ("blockId".to_string(), Value::String(i))));
    attrs.insert(
        "state".into(),
        Value::String(
            if decided == Decision::Decided {
                "decided"
            } else {
                "undecided"
            }
            .into(),
        ),
    );
    let content = if block.kind == "paragraph" {
        block.content
    } else {
        text_of(&block)
    };
    Node::element("decisionItem", attrs, content)
}

fn text_of(n: &Node) -> Vec<Node> {
    let t = n.plain_text();
    if t.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(&t, Vec::new())]
    }
}

/// The rows of a `:::table` container: `::tr` starts a row, cells join the current row, other blocks get a cell.
pub(super) fn table_rows(blocks: Vec<Node>) -> Vec<Node> {
    let mut rows: Vec<Node> = Vec::new();
    for b in blocks {
        if b.kind == "tableRow" {
            rows.push(Node::element("tableRow", Map::new(), Vec::new()));
            continue;
        }
        let cell = if b.kind == "tableCell" || b.kind == "tableHeader" {
            b
        } else {
            Node::element("tableCell", Map::new(), vec![b])
        };
        if rows.is_empty() {
            rows.push(Node::element("tableRow", Map::new(), Vec::new()));
        }
        if let Some(r) = rows.last_mut() {
            r.content.push(cell);
        }
    }
    rows
}
