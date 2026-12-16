//! Node-level pieces of `repair`: required attrs, embeds, unwrapping, code text, marks.
use super::clean::{clean_attrs, clean_attrs_noted};
use super::tally::Found;
use crate::model::Node;
use crate::norm::{fixup, merge_text};
use crate::schema::{NodeSpec, Schema, schema};
use crate::text;
use crate::urls;
use serde_json::{Map, Value};
use std::mem;

/// A child that fits nowhere: block containers give up their children, textblocks their text.
pub(super) fn unwrap_or_text(n: Node, s: &Schema) -> Vec<Node> {
    let Some((_, spec)) = s.node(&n.kind) else {
        return Vec::new();
    };
    if spec.inline || n.content.is_empty() {
        return Vec::new();
    }
    if spec.inline_content(s) {
        let text = n.plain_text();
        return if text.is_empty() {
            Vec::new()
        } else {
            vec![Node::text(&text, Vec::new())]
        };
    }
    n.content
}

/// Inside code blocks hard breaks become newlines and inline atoms disappear.
pub(super) fn code_text(kids: Vec<Node>) -> Vec<Node> {
    kids.into_iter()
        .filter_map(|k| match k.kind.as_str() {
            "text" => Some(Node::text(k.text.as_deref().unwrap_or(""), Vec::new())),
            "hardBreak" => Some(Node::text("\n", Vec::new())),
            _ => None,
        })
        .collect()
}

pub(super) fn strip_marks(s: &Schema, pspec: &NodeSpec, kids: Vec<Node>) -> Vec<Node> {
    let Some(allowed) = &pspec.marks else {
        return kids;
    };
    let kids = kids
        .into_iter()
        .map(|mut k| {
            k.marks
                .retain(|m| s.mark(&m.kind).is_some_and(|(i, _)| allowed.contains(&i)));
            k
        })
        .collect();
    merge_text(kids)
}

pub(crate) fn default_attrs(spec: &NodeSpec) -> Map<String, Value> {
    spec.attrs
        .iter()
        .map(|a| (a.name.clone(), a.default.clone()))
        .collect()
}

/// An embed on an allow-listed host stays an embed (its attr changes noted in `found`); any other http(s) URL
/// becomes a link card; else it is dropped.
pub(super) fn embed_or_card(mut n: Node, found: &mut Found) -> Vec<Node> {
    let s = schema();
    let raw = n.attr_str("url").unwrap_or("").to_string();
    if urls::embed_provider(&raw).is_some()
        && let Some((_, spec)) = s.node("embed")
    {
        n.attrs = clean_attrs_noted(&spec.attrs, mem::take(&mut n.attrs), found);
        n.content.clear();
        fixup(&mut n);
        return vec![n];
    }
    let Some((_, card)) = s.node("linkCard") else {
        return Vec::new();
    };
    let mut attrs = Map::new();
    attrs.insert("url".into(), Value::String(raw));
    if let Some(id) = n.attrs.get("blockId") {
        attrs.insert("blockId".into(), id.clone());
    }
    let attrs = clean_attrs(&card.attrs, attrs);
    if attrs.get("url").is_none_or(Value::is_null) {
        return Vec::new();
    }
    vec![Node {
        kind: "linkCard".into(),
        attrs,
        ..Node::default()
    }]
}

/// A node `validate` would refuse for a missing required attr: inline atoms become their text, blocks are dropped.
/// Readers compare repaired old content with repaired new content, so such a node left in Yjs is not rewritten.
pub(super) fn required_fallback(spec: &NodeSpec, n: Node) -> Vec<Node> {
    if !spec.inline {
        return Vec::new();
    }
    let text = text::inline_text(&n);
    if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(&text, n.marks)]
    }
}
