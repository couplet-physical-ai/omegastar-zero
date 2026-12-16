//! Directive output: inline atoms, leaf blocks, container fences and block-id comments.
use super::super::PageTitle;
use super::super::read::{alias_out, hidden, label_attr};
use super::super::syntax::{self, CONTAINERS, INLINES, LEAVES};
use super::inert::{self, attr, label};
use crate::markdown::write::inert::AttrValue;
use crate::mentions::person_id;
use crate::model::Node;
use crate::schema::{AttrSpec, AttrType, schema};
use serde_json::Value;

/// Attrs written even when they hold their default.
const ALWAYS: &[(&str, &str)] = &[("toc", "minLevel"), ("toc", "maxLevel"), ("panel", "kind")];

/// Attrs derived on read, never written.
const SKIP: &[(&str, &str)] = &[("embed", "provider")];

/// An attr value as directive text (`None` for null).
pub(super) fn value_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(a) => Some(a.iter().filter_map(value_str).collect::<Vec<_>>().join(",")),
        Value::Null | Value::Object(_) => None,
    }
}

fn listed(table: &[(&str, &str)], kind: &str, name: &str) -> bool {
    table.iter().any(|(k, a)| *k == kind && *a == name)
}

fn shown(n: &Node, a: &AttrSpec) -> Option<String> {
    let v = n.attrs.get(&a.name)?;
    let skip =
        a.name == "blockId" || a.strip_on_write || label_attr(&n.kind) == Some(a.name.as_str());
    let skip = skip || listed(SKIP, &n.kind, &a.name);
    let default = *v == a.default && !listed(ALWAYS, &n.kind, &a.name);
    if skip || default {
        return None;
    }
    let alias = alias_out(&n.kind, &a.name);
    Some(attr(
        if alias.is_empty() { &a.name } else { alias },
        &value_str(v)?,
        AttrValue::from(a.kind == AttrType::Url),
    ))
}

/// `{k=v ...}` in schema order without blockId, the label attr, nulls and defaults (empty when nothing is left).
pub(super) fn attrs(n: &Node) -> String {
    let Some((_, spec)) = schema().node(&n.kind) else {
        return String::new();
    };
    let parts: Vec<String> = spec.attrs.iter().filter_map(|a| shown(n, a)).collect();
    if parts.is_empty() {
        String::new()
    } else {
        format!("{{{}}}", parts.join(" "))
    }
}

/// An inline atom: `:mention[Ana]{id=…}`, `:page[]{id=…}`, `:mention[]` (nothing else to say), `$x^2$`, ...
pub(super) fn inline(n: &Node, page_title: Option<PageTitle<'_>>) -> String {
    let attr_str = |k: &str| n.attr_str(k).unwrap_or("").to_string();
    match n.kind.as_str() {
        "math" => math(&attr_str("latex")),
        "pageLink" => {
            let title = page_title
                .and_then(|f| f(&attr_str("pageId")))
                .unwrap_or_default();
            format!(":page{}{}", label(&title), attrs(n))
        }
        "mention" if let Some(link) = mention_link(n) => link,
        kind => {
            let Some(name) = syntax::name_of(INLINES, kind) else {
                return String::new();
            };
            let text = label_attr(kind)
                .and_then(|a| n.attr_str(a))
                .map_or_default(label);
            let a = attrs(n);
            let text = if text.is_empty() && a.is_empty() {
                "[]".to_string()
            } else {
                text
            };
            format!(":{name}{text}{a}")
        }
    }
}

/// `@[Label](person:<uuid>)` for a mention with a person id and a one-line label (the shared mention markup), else
/// `None` (the directive keeps the rest).
fn mention_link(n: &Node) -> Option<String> {
    let id = person_id(n)?;
    let name = n.attr_str("label")?;
    if name.trim().is_empty() || name.contains(['\n', '\r']) {
        return None;
    }
    Some(format!("@{}(person:{id})", label(name)))
}

/// `$latex$` when pulldown-cmark reads it back unchanged and a renderer without math reads it as plain text, else
/// `:math{latex="…"}`.
fn math(latex: &str) -> String {
    let edges = latex.trim() == latex && !latex.ends_with('\\');
    let plain =
        !latex.is_empty() && edges && !latex.contains(['$', '\n', '\r']) && braces_balanced(latex);
    if plain && inert::plain_math(latex) {
        format!("${latex}$")
    } else {
        format!(":math{{{}}}", attr("latex", latex, AttrValue::Plain))
    }
}

/// Balanced as the reader counts them: a backslash escapes the next character (`\{}` is unbalanced, `\{x\}` is not).
fn braces_balanced(s: &str) -> bool {
    let (mut depth, mut escaped) = (0i64, false);
    for c in s.chars() {
        depth += match (escaped, c) {
            (false, '{') => 1,
            (false, '}') => -1,
            _ => 0,
        };
        escaped = !escaped && c == '\\';
        if depth < 0 {
            return false;
        }
    }
    depth == 0
}

/// A leaf block directive line (`::toc{…}`), or `None` for nodes that are not leaf directives.
pub(super) fn leaf(n: &Node) -> Option<String> {
    let name = syntax::name_of(LEAVES, &n.kind)?;
    Some(format!("::{name}{}", attrs(n)))
}

/// An opening fence: `:::panel{kind=warning}` with `colons` colons.
pub(super) fn fence(n: &Node, colons: usize) -> String {
    let name = syntax::name_of(CONTAINERS, &n.kind).unwrap_or("panel");
    format!("{}{name}{}", ":".repeat(colons), attrs(n))
}

/// Hidden attrs of `n` that differ from their default, as comment pairs (`textAlign` is `align`).
pub(super) fn hidden_pairs(n: &Node) -> Vec<(String, String)> {
    let Some((_, spec)) = schema().node(&n.kind) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for name in hidden(&n.kind) {
        let Some(a) = spec.attr(name) else { continue };
        let Some(v) = n.attrs.get(*name).filter(|v| **v != a.default) else {
            continue;
        };
        let key = if *name == "textAlign" { "align" } else { name };
        out.extend(value_str(v).map(|v| (key.to_string(), v)));
    }
    out
}

/// A comment that changes nothing, written before text that must not start a line.
pub(super) const NOOP: &str = "<!-- indent=0 -->";

/// `<!-- b:ID b:ID2 key=value -->`, or `None` when there is nothing to carry.
pub(super) fn comment(ids: &[&str], pairs: &[(String, String)]) -> Option<String> {
    if ids.is_empty() && pairs.is_empty() {
        return None;
    }
    let mut out = String::from("<!--");
    for id in ids {
        out.push_str(" b:");
        out.push_str(id);
    }
    for (k, v) in pairs {
        out.push(' ');
        out.push_str(&attr(k, v, AttrValue::Plain));
    }
    out.push_str(" -->");
    Some(out)
}
