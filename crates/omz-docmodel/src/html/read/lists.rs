//! Bullet, ordered, task and decision lists, with GitHub, Google Docs and Confluence task markup.
use super::flow::Flow;
use super::own::data_attrs;
use super::{Ctx, Reader};
use crate::html::arena::{Dom, El};
use crate::model::Node;
use serde_json::{Map, Value};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Bullet,
    Ordered,
    Task,
    Decision,
}

impl Kind {
    /// (list node, item node)
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Kind::Bullet => ("bulletList", "listItem"),
            Kind::Ordered => ("orderedList", "listItem"),
            Kind::Task => ("taskList", "taskItem"),
            Kind::Decision => ("decisionList", "decisionItem"),
        }
    }
}

pub(super) fn bullet(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    list(r, el, ctx, flow, Kind::Bullet);
}

pub(super) fn ordered(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    list(r, el, ctx, flow, Kind::Ordered);
}

pub(super) fn task_list(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    list(r, el, ctx, flow, Kind::Task);
}

pub(super) fn decision_list(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    list(r, el, ctx, flow, Kind::Decision);
}

fn list(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow, kind: Kind) {
    if !ctx.room(3) {
        return super::block(r, el, ctx, flow);
    }
    let confluence = el.has_class("inline-task-list");
    let plain = matches!(kind, Kind::Bullet | Kind::Ordered);
    let kind = if plain && all_tasks(r.dom, el, Dialect::from(confluence)) {
        Kind::Task
    } else {
        kind
    };
    let items = items(r, el, &ctx.deeper(1), kind, Dialect::from(confluence));
    if items.is_empty() {
        return;
    }
    let node = r.node(kind.names().0, list_attrs(el, kind), items);
    flow.block(node);
}

fn list_attrs(el: El<'_>, kind: Kind) -> Map<String, Value> {
    let mut attrs = data_attrs(el, kind.names().0);
    if kind != Kind::Ordered {
        return attrs;
    }
    attrs.remove("type");
    if let Some(start) = el.attr("start").and_then(|s| s.trim().parse::<i64>().ok()) {
        attrs.insert("start".into(), start.into());
    }
    if let Some(t) = el
        .attr("type")
        .filter(|t| ["1", "a", "A", "i", "I"].contains(t))
    {
        attrs.insert("type".into(), t.into());
    }
    attrs
}

flag! {
    /// The HTML a list comes from.
    enum Dialect { Confluence, Plain }
}

/// `<li>` children become items; anything else between them joins the previous item.
fn items(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, kind: Kind, confluence: Dialect) -> Vec<Node> {
    let dom = r.dom;
    let mut out: Vec<Node> = Vec::new();
    for &c in dom.children(el.id) {
        if r.exhausted() {
            break;
        }
        match dom.el(c).filter(|li| li.name == "li") {
            Some(li) => {
                let node = item(r, li, ctx, kind, confluence);
                out.push(node);
            }
            None => stray(r, c, ctx, kind, &mut out),
        }
    }
    out
}

fn stray(r: &mut Reader<'_>, id: usize, ctx: &Ctx, kind: Kind, out: &mut Vec<Node>) {
    let blocks = r.blocks_of_ids(&[id], &ctx.deeper(1));
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut().filter(|_| kind != Kind::Decision) {
        last.content.extend(blocks);
    } else {
        let node = r.node(kind.names().1, Map::new(), shape(kind, blocks));
        out.push(node);
    }
}

fn item(r: &mut Reader<'_>, li: El<'_>, ctx: &Ctx, kind: Kind, confluence: Dialect) -> Node {
    let name = kind.names().1;
    let view = dom_view(r.dom, li).filter(|_| kind == Kind::Decision);
    let mut attrs = data_attrs(view.unwrap_or(li), name);
    if kind == Kind::Task && !attrs.contains_key("checked") {
        attrs.insert(
            "checked".into(),
            task_state(r.dom, li, confluence).unwrap_or(false).into(),
        );
    }
    let content = if kind == Kind::Decision {
        inline_only(r.textblock_of(
            li.id,
            &ctx.deeper(1),
            Node::element("paragraph", Map::new(), Vec::new()),
        ))
    } else {
        lead_paragraph(r.blocks_of(li.id, &ctx.deeper(1)))
    };
    r.node(name, attrs, content)
}

/// `DocStatic`'s `li.node-decisionItem > div.os-decision[data-state][data-block-id]`.
fn dom_view<'d>(dom: &'d Dom, li: El<'d>) -> Option<El<'d>> {
    dom.child_els(li.id).find(|c| c.has_class("os-decision"))
}

fn shape(kind: Kind, blocks: Vec<Node>) -> Vec<Node> {
    if kind == Kind::Decision {
        inline_only(blocks)
    } else {
        lead_paragraph(blocks)
    }
}

/// List items start with a paragraph.
fn lead_paragraph(mut blocks: Vec<Node>) -> Vec<Node> {
    if blocks.first().is_none_or(|b| b.kind != "paragraph") {
        blocks.insert(0, Node::element("paragraph", Map::new(), Vec::new()));
    }
    blocks
}

/// Decision items hold inline content: textblocks joined by hard breaks.
fn inline_only(blocks: Vec<Node>) -> Vec<Node> {
    let mut out = Vec::new();
    for b in blocks
        .into_iter()
        .filter(|b| matches!(b.kind.as_str(), "paragraph" | "heading"))
    {
        if !out.is_empty() {
            out.push(Node::element("hardBreak", Map::new(), Vec::new()));
        }
        out.extend(b.content);
    }
    out
}

fn all_tasks(dom: &Dom, el: El<'_>, confluence: Dialect) -> bool {
    let mut lis = dom.child_els(el.id).filter(|c| c.name == "li").peekable();
    lis.peek().is_some() && lis.all(|li| task_state(dom, li, confluence).is_some())
}

/// `Some(checked)` when `li` is a task item.
fn task_state(dom: &Dom, li: El<'_>, confluence: Dialect) -> Option<bool> {
    if let Some(c) = li.attr("data-checked") {
        return Some(c == "true");
    }
    if li.attr("role") == Some("checkbox") {
        return Some(li.attr("aria-checked") == Some("true"));
    }
    if confluence == Dialect::Confluence {
        return Some(li.has_class("checked"));
    }
    leading_checkbox(dom, li)
}

/// A checkbox before any text (GitHub `task-list-item`, plain pastes); one inside a nested list is that list's.
fn leading_checkbox(dom: &Dom, li: El<'_>) -> Option<bool> {
    let mut stack: Vec<usize> = dom.children(li.id).iter().rev().copied().collect();
    for _ in 0..16 {
        let n = stack.pop()?;
        if dom.text(n).is_some_and(|t| !t.trim().is_empty()) {
            return None;
        }
        if let Some(e) = dom.el(n).filter(|e| e.name == "input") {
            let checkbox = e
                .attr("type")
                .is_some_and(|t| t.eq_ignore_ascii_case("checkbox"));
            return checkbox.then(|| e.attr("checked").is_some());
        }
        if dom
            .el(n)
            .is_some_and(|e| matches!(e.name, "ul" | "ol" | "li"))
        {
            continue;
        }
        stack.extend(dom.children(n).iter().rev());
    }
    None
}
