//! `ac:adf-extension`: ADF nodes the storage format has no element for (decisions, new-editor panels, nested
//! expands). Known nodes are mapped; anything else converts its `ac:adf-fallback` HTML instead (never both).
use super::NoteKind;
use super::cx::{Cx, Fl, Item, Target, cut16, node, opt_str, safe_token};
use super::flow::clean_run;
use super::math;
use crate::model::Node;
use serde_json::json;

const PANEL_KINDS: &[&str] = &["info", "note", "tip", "warning", "error", "success"];

/// ADF node types of macros (Forge apps among them).
const EXTENSIONS: &[&str] = &["extension", "inline-extension", "bodied-extension"];

type AdfHandler = fn(&mut Cx<'_>, usize, &Fl) -> Option<Vec<Item>>;

const ADF: &[(&str, AdfHandler)] = &[
    ("decision-list", decisions),
    ("panel", panel),
    ("nested-expand", expand),
    ("expand", expand),
];

pub(super) fn extension(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let d = cx.dom;
    let adf = d.child(el, "ac:adf-node");
    let kind = adf
        .and_then(|n| d.attr(n, "type"))
        .unwrap_or("")
        .trim()
        .to_string();
    if let Some(n) = adf
        && let Some(out) = forge(cx, n, &kind, fl)
    {
        return out;
    }
    let handler = ADF.iter().find(|(k, _)| *k == kind).map(|(_, h)| *h);
    if let (Some(n), Some(h)) = (adf, handler)
        && let Some(out) = h(cx, n, fl)
    {
        return out;
    }
    let key = adf
        .and_then(|n| attr(cx, n, "extension-key"))
        .and_then(|k| safe_token(&k, 64));
    let detail = key.map_or_else(
        || "converted from its fallback HTML".to_string(),
        |k| format!("extension: {k}"),
    );
    cx.note(
        NoteKind::UnmappedMacro,
        &format!("adf:{}", safe_token(&kind, 40).unwrap_or_default()),
        &detail,
    );
    d.child(el, "ac:adf-fallback")
        .map_or_default(|f| cx.items(f, fl))
}

/// Forge macros (key `<app>/<env>/static/<key>`) saved with their source in `guest-params`: LaTeX Math, Easy Math,
/// units, Mermaid; `project-linker` (live data from another product) is dropped with a note.
fn forge(cx: &mut Cx<'_>, node: usize, kind: &str, fl: &Fl) -> Option<Vec<Item>> {
    if !EXTENSIONS.contains(&kind) {
        return None;
    }
    match canonical(&forge_key(cx, node)?) {
        "mathinline" => Some(vec![math::inline(cx, &source(cx, node)?, fl)]),
        "mathblock" => {
            let (latex, anchor) = (source(cx, node)?, guest_param(cx, node, "anchor"));
            Some(math::block(cx, node, &latex, anchor))
        }
        "unit" => Some(vec![math::inline(
            cx,
            &math::forge_unit(&source(cx, node)?),
            fl,
        )]),
        other => forge_other(cx, node, other),
    }
}

fn forge_other(cx: &mut Cx<'_>, node: usize, key: &str) -> Option<Vec<Item>> {
    match key {
        "mermaid-diagram" => mermaid(cx, node),
        "project-linker" => {
            cx.lossy(
                "project-linker",
                "a panel of linked Atlassian projects (live data) was dropped",
            );
            Some(Vec::new())
        }
        _ => None,
    }
}

/// Easy Math's keys as the LaTeX Math macro they match.
fn canonical(key: &str) -> &str {
    match key {
        "eazy-math-inline" | "easy-math-inline" => "mathinline",
        "eazy-math-block" | "easy-math-block" => "mathblock",
        k => k,
    }
}

/// The LaTeX a Forge math macro was saved with (`latex`, Easy Math's `body`).
fn source(cx: &Cx<'_>, node: usize) -> Option<String> {
    let src = guest_param(cx, node, "latex").or_else(|| guest_param(cx, node, "body"))?;
    Some(src.trim().to_string())
}

/// A Forge Mermaid diagram draws the page's `index`-th Mermaid code block.
fn mermaid(cx: &mut Cx<'_>, node: usize) -> Option<Vec<Item>> {
    let index: usize = guest_param(cx, node, "index")?.trim().parse().ok()?;
    let src = cx.numbers.mermaid.get(index)?;
    Some(vec![Item::Block(math::block_node(
        "diagram",
        &[("kind", json!("mermaid"))],
        src,
    ))])
}

/// The macro key of an extension: the last segment of a Forge key (`…/static/mathblock`), else the whole key.
pub(super) fn forge_key(cx: &Cx<'_>, node: usize) -> Option<String> {
    let k = attr(cx, node, "extension-key")?;
    Some(
        k.rsplit('/')
            .next()
            .unwrap_or(&k)
            .trim()
            .to_ascii_lowercase(),
    )
}

/// `guest-params` → `key` inside the extension's `parameters`: the value the macro was saved with.
pub(super) fn guest_param(cx: &Cx<'_>, node: usize, key: &str) -> Option<String> {
    let d = cx.dom;
    let is_attr =
        |a: usize| d.name(a) == "ac:adf-attribute" && d.attr(a, "key") == Some("parameters");
    let params = d.child_els(node).find(|&a| is_attr(a))?;
    let guest = descendant_param(cx, params, "guest-params")?;
    let p = d
        .child_els(guest)
        .find(|&p| d.name(p) == "ac:adf-parameter" && d.attr(p, "key") == Some(key))?;
    let v = d.text(p).trim().to_string();
    (!v.is_empty()).then_some(v)
}

/// The first `ac:adf-parameter key=<key>` under `el` (pre-order, iterative).
fn descendant_param(cx: &Cx<'_>, el: usize, key: &str) -> Option<usize> {
    let d = cx.dom;
    let mut stack: Vec<usize> = d.child_els(el).collect();
    stack.reverse();
    while let Some(p) = stack.pop() {
        if d.name(p) == "ac:adf-parameter" && d.attr(p, "key") == Some(key) {
            return Some(p);
        }
        let start = stack.len();
        stack.extend(d.child_els(p));
        stack.get_mut(start..).unwrap_or_default().reverse();
    }
    None
}

/// An `ac:adf-attribute key=…` value.
fn attr(cx: &Cx<'_>, n: usize, key: &str) -> Option<String> {
    let d = cx.dom;
    let a = d
        .child_els(n)
        .find(|&a| d.name(a) == "ac:adf-attribute" && d.attr(a, "key") == Some(key))?;
    let v = d.text(a).trim().to_string();
    (!v.is_empty()).then_some(v)
}

fn content(cx: &Cx<'_>, n: usize) -> Option<usize> {
    cx.dom.child(n, "ac:adf-content")
}

fn decisions(cx: &mut Cx<'_>, n: usize, fl: &Fl) -> Option<Vec<Item>> {
    let d = cx.dom;
    let inner = fl.nest(2);
    let is_item =
        |c: usize| d.name(c) == "ac:adf-node" && d.attr(c, "type") == Some("decision-item");
    let items: Vec<Node> = d
        .child_els(n)
        .filter(|&c| is_item(c))
        .map(|c| decision(cx, c, &inner))
        .collect();
    if items.is_empty() {
        return None;
    }
    Some(vec![Item::Block(node("decisionList", &[], items))])
}

fn decision(cx: &mut Cx<'_>, c: usize, fl: &Fl) -> Node {
    let undecided = attr(cx, c, "state").is_some_and(|s| s.eq_ignore_ascii_case("undecided"));
    let items = content(cx, c).map_or_default(|b| cx.items(b, &fl.text()));
    let state = if undecided { "undecided" } else { "decided" };
    let (content, targets) = inline_only(items);
    let mut item = node(
        "decisionItem",
        &[("state", json!(state))],
        clean_run(content),
    );
    if !targets.is_empty() {
        let id = cx.ensure_id(&mut item);
        for t in targets {
            cx.bind(t, &id);
        }
    }
    item
}

/// Decision items hold inline content only: blocks inside are reduced to their text; anchors bind to the item.
fn inline_only(items: Vec<Item>) -> (Vec<Node>, Vec<Target>) {
    let mut out = Vec::new();
    let mut targets = Vec::new();
    for it in items {
        match it {
            Item::Inline(n) => out.push(n),
            Item::Block(b) => out.push(Node::text(&format!(" {} ", b.plain_text()), Vec::new())),
            Item::Target(t) => targets.push(t),
        }
    }
    (out, targets)
}

#[expect(
    clippy::unnecessary_wraps,
    reason = "the macro handler table needs one signature for every handler"
)]
fn panel(cx: &mut Cx<'_>, n: usize, fl: &Fl) -> Option<Vec<Item>> {
    let t = attr(cx, n, "panel-type")
        .unwrap_or_else(|| "info".into())
        .to_ascii_lowercase();
    let known = PANEL_KINDS.contains(&t.as_str());
    let (kind, exact) = match attr(cx, n, "panel-color") {
        Some(c) if !known => super::macros::panel_kind(&c),
        Some(_) => (t.as_str(), false),
        None => (if known { t.as_str() } else { "note" }, true),
    };
    let kind = kind.to_string();
    let emoji = attr(cx, n, "panel-icon-text").map(|e| cut16(&e, 32));
    if !exact {
        cx.lossy(
            "panel.style",
            "panel colours and border were dropped (panels render neutrally)",
        );
    }
    let blocks = content(cx, n).map_or_default(|b| cx.blocks_of(b, &fl.nest(1)));
    Some(vec![Item::Block(cx.container(
        "panel",
        &[("kind", json!(kind)), ("emoji", opt_str(emoji))],
        blocks,
    ))])
}

#[expect(
    clippy::unnecessary_wraps,
    reason = "the macro handler table needs one signature for every handler"
)]
fn expand(cx: &mut Cx<'_>, n: usize, fl: &Fl) -> Option<Vec<Item>> {
    let title = cut16(&attr(cx, n, "title").unwrap_or_default(), 500);
    let blocks = content(cx, n).map_or_default(|b| cx.blocks_of(b, &fl.nest(1)));
    Some(vec![Item::Block(cx.container(
        "expand",
        &[("title", json!(title))],
        blocks,
    ))])
}
