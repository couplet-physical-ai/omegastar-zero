// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Word list paragraphs (`style="mso-list:l0 level2 lfo1"`) regrouped into nested lists. The typed bullet or number
//! (`mso-list:Ignore`) only decides bullet vs ordered; numbering restarts at 1.
use super::LIMIT;
use super::blocks::find_by;
use super::flow::collapse;
use crate::html::arena::{Dom, El};
use crate::html::style;
use crate::model::Node;
use serde_json::{Map, Value, json};

/// Temporary paragraph attr carrying `{level, ordered}` until the containing flow groups it (repair drops strays).
pub(super) const TAG: &str = "__msoList";

pub(super) fn tag(dom: &Dom, el: El<'_>, level: u32) -> Value {
    let marker = find_by(dom, el.id, &|e| {
        e.attr("style").is_some_and(|s| style::parse(s).mso_ignore)
    });
    let ordered = marker.is_some_and(|m| is_ordered(&marker_text(dom, m)));
    json!({ "level": level.clamp(1, 9), "ordered": ordered })
}

fn marker_text(dom: &Dom, el: El<'_>) -> String {
    let mut out = String::new();
    let mut stack = vec![el.id];
    while let Some(n) = stack.pop().filter(|_| out.len() < 64) {
        out.push_str(dom.text(n).unwrap_or(""));
        stack.extend(dom.children(n).iter().rev());
    }
    collapse(&out).trim().replace('\u{a0}', "")
}

/// `1.`, `a)`, `(iv)`, `IV.` are numbers; `·`, `o`, `§`, `-` are bullets.
fn is_ordered(marker: &str) -> bool {
    let m = marker.trim().trim_start_matches('(');
    let body = m.trim_end_matches(['.', ')']);
    body.len() < m.len()
        && !body.is_empty()
        && body.len() <= 6
        && body.chars().all(|c| c.is_ascii_alphanumeric())
}

struct Open {
    level: u32,
    ordered: bool,
    list: Node,
}

/// Groups consecutive tagged paragraphs of a flow (at `depth`) into nested lists that fit the depth limit.
pub(super) fn group(blocks: Vec<Node>, depth: usize) -> Vec<Node> {
    if !blocks.iter().any(|b| b.attrs.contains_key(TAG)) {
        return blocks;
    }
    let fits = (depth + 3 <= LIMIT).then(|| (LIMIT - depth - 3) / 2 + 1);
    let mut out = Vec::with_capacity(blocks.len());
    let mut stack: Vec<Open> = Vec::new();
    for mut b in blocks {
        let tag = b.attrs.remove(TAG);
        if let Some((t, max)) = tag.zip(fits) {
            push_item(&mut stack, &mut out, b, &t, max);
        } else {
            close_all(&mut stack, &mut out);
            out.push(b);
        }
    }
    close_all(&mut stack, &mut out);
    out
}

fn push_item(stack: &mut Vec<Open>, out: &mut Vec<Node>, para: Node, tag: &Value, max: usize) {
    let max = u64::try_from(max).unwrap_or(u64::MAX);
    let level = u32::try_from(tag["level"].as_u64().unwrap_or(1).min(max)).unwrap_or(u32::MAX);
    let ordered = tag["ordered"].as_bool().unwrap_or(false);
    while stack.last().is_some_and(|o| o.level > level) {
        close_one(stack, out);
    }
    if stack
        .last()
        .is_some_and(|o| o.level == level && o.ordered != ordered)
    {
        close_one(stack, out);
    }
    if stack.last().is_none_or(|o| o.level != level) {
        let kind = if ordered { "orderedList" } else { "bulletList" };
        stack.push(Open {
            level,
            ordered,
            list: Node::element(kind, Map::new(), Vec::new()),
        });
    }
    if let Some(top) = stack.last_mut() {
        top.list
            .content
            .push(Node::element("listItem", Map::new(), vec![para]));
    }
}

/// Closes the innermost list into its parent's last item (or the output).
fn close_one(stack: &mut Vec<Open>, out: &mut Vec<Node>) {
    let Some(top) = stack.pop() else { return };
    match stack.last_mut().and_then(|p| p.list.content.last_mut()) {
        Some(item) => item.content.push(top.list),
        None => out.push(top.list),
    }
}

fn close_all(stack: &mut Vec<Open>, out: &mut Vec<Node>) {
    while !stack.is_empty() {
        close_one(stack, out);
    }
}
