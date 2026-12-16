//! Lists: `ul`/`ol`/`li` and Confluence task lists (`ac:task-list` > `ac:task`).
use super::cx::{Cx, Fl, Item, node, para};
use super::dom::Kid;
use super::flow::collapse;
use crate::model::Node;
use serde_json::{Value, json};
use std::mem;

const OL_TYPES: &[&str] = &["1", "a", "A", "i", "I"];

/// One list flavour: the source item tag, the item node, and how to build an item.
struct Spec {
    tag: &'static str,
    kind: &'static str,
    build: fn(&mut Cx<'_>, usize, &Fl) -> Node,
}

const BULLETS: Spec = Spec {
    tag: "li",
    kind: "listItem",
    build: list_item,
};
const TASKS: Spec = Spec {
    tag: "ac:task",
    kind: "taskItem",
    build: task,
};

pub(super) fn list(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let items = list_items(cx, el, &fl.nest(2), &BULLETS);
    if items.is_empty() {
        return Vec::new();
    }
    if cx.dom.name(el) != "ol" {
        return vec![Item::Block(claimed(cx, node("bulletList", &[], items)))];
    }
    let start = cx
        .dom
        .attr(el, "start")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .map_or(1, |s| s.clamp(0, 999_999));
    let kind = cx
        .dom
        .attr(el, "type")
        .filter(|t| OL_TYPES.contains(t))
        .map_or(Value::Null, |t| json!(t));
    vec![Item::Block(claimed(
        cx,
        node(
            "orderedList",
            &[("start", json!(start)), ("type", kind)],
            items,
        ),
    ))]
}

/// An `li` outside any list becomes a one-item bullet list.
pub(super) fn orphan_item(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let item = list_item(cx, el, &fl.nest(2));
    vec![Item::Block(node("bulletList", &[], vec![item]))]
}

pub(super) fn task_list(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let items = list_items(cx, el, &fl.nest(2), &TASKS);
    if items.is_empty() {
        return Vec::new();
    }
    vec![Item::Block(claimed(cx, node("taskList", &[], items)))]
}

pub(super) fn orphan_task(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let item = task(cx, el, &fl.nest(2));
    vec![Item::Block(node("taskList", &[], vec![item]))]
}

/// Items in order; anything else inside the list joins the previous item (or starts one).
fn list_items(cx: &mut Cx<'_>, el: usize, fl: &Fl, spec: &Spec) -> Vec<Node> {
    let dom = cx.dom;
    let mut out: Vec<Node> = Vec::new();
    let mut stray: Vec<Item> = Vec::new();
    for kid in dom.kids(el) {
        match kid {
            Kid::El(j) if dom.name(*j) == spec.tag => {
                absorb(cx, &mut out, &mut stray, spec);
                out.push((spec.build)(cx, *j, fl));
            }
            Kid::El(j) => stray.extend(cx.element(*j, fl)),
            Kid::Text(t) => stray.push(Item::Inline(Node::text(&collapse(t), Vec::new()))),
        }
    }
    absorb(cx, &mut out, &mut stray, spec);
    out
}

fn absorb(cx: &mut Cx<'_>, out: &mut Vec<Node>, stray: &mut Vec<Item>, spec: &Spec) {
    if stray.is_empty() {
        return;
    }
    let blocks = cx.group(mem::take(stray), &para(Vec::new()));
    if blocks.is_empty() {
        return;
    }
    match out.last_mut() {
        Some(last) => last.content.extend(blocks),
        None => out.push(node(spec.kind, &[], first_para(blocks))),
    }
}

fn list_item(cx: &mut Cx<'_>, li: usize, fl: &Fl) -> Node {
    let blocks = cx.blocks_of(li, fl);
    claimed(cx, node("listItem", &[], first_para(blocks)))
}

fn claimed(cx: &mut Cx<'_>, mut n: Node) -> Node {
    cx.claim(&mut n);
    n
}

/// `ac:task`: `ac:task-status` complete → checked; `ac:task-body` → the item's blocks.
fn task(cx: &mut Cx<'_>, t: usize, fl: &Fl) -> Node {
    let d = cx.dom;
    let checked = d
        .child(t, "ac:task-status")
        .is_some_and(|s| d.text(s).trim().eq_ignore_ascii_case("complete"));
    let mut blocks = Vec::new();
    for j in d.child_els(t) {
        if d.name(j) == "ac:task-body" {
            blocks.extend(cx.blocks_of(j, fl));
        } else if d.name(j) == "ac:task-list" {
            let items = cx.element(j, fl);
            blocks.extend(cx.group(items, &para(Vec::new())));
        }
    }
    claimed(
        cx,
        node(
            "taskItem",
            &[("checked", json!(checked))],
            first_para(blocks),
        ),
    )
}

/// List and task items start with a paragraph (schema `paragraph block*`).
pub(super) fn first_para(mut blocks: Vec<Node>) -> Vec<Node> {
    if blocks.first().is_none_or(|b| b.kind != "paragraph") {
        blocks.insert(0, para(Vec::new()));
    }
    blocks
}
