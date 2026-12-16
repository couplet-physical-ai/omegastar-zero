// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Output stays inert for renderers with raw HTML and GFM autolinks on: directive text escapes tag-like `<`,
//! entity-like `&` and bare URLs; a comment that opens a line (an HTML block there) is never followed by a tag.
use super::super::PageTitle;
use super::super::syntax;
use super::escape::{autolink_like, entity_like, scheme_colon, tag_like, tag_start, www_dot};
use crate::model::Node;
use serde_json::Value;

/// Written before a textblock line that must not start with `[label]:` or a comment: an empty underline is inline
/// HTML that opens no HTML block, and the reader reads it as nothing.
pub(super) const GUARD: &str = "<u></u>";

/// `[label]` for output.
pub(super) fn label(s: &str) -> String {
    harden(&syntax::label_out(s), Autolinks::Escape)
}

flag! {
    /// What an attr value is.
    pub(super) enum AttrValue { OwnUrl, Plain }
}

/// `key=value` for output; a bare value GFM would autolink is quoted and escaped unless it is the node's own URL.
pub(super) fn attr(key: &str, value: &str, url: AttrValue) -> String {
    let out = syntax::attr(key, value);
    let quoted = out.get(key.len() + 1..).is_some_and(|v| v.starts_with('"'));
    if quoted {
        return harden(&out, Autolinks::from(url == AttrValue::Plain));
    }
    if url == AttrValue::OwnUrl || !autolink_like(value) {
        return out;
    }
    format!("{key}=\"{}\"", harden(value, Autolinks::Escape))
}

/// Inline math source that reads as plain text without math support: no tag, code span, link bracket or bare URL.
pub(super) fn plain_math(latex: &str) -> bool {
    !tag_like(latex) && !latex.contains(['`', '[', ']']) && !autolink_like(latex)
}

flag! {
    /// Whether text GFM would autolink is escaped.
    enum Autolinks { Escape, Keep }
}

/// A backslash before each plain character a renderer would turn into markup (escaped pairs are kept as they are).
fn harden(s: &str, autolinks: Autolinks) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 8);
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        let escaped = c == '\\';
        if !escaped && risky(&chars, i, autolinks) {
            out.push('\\');
        }
        out.push(c);
        if escaped {
            out.extend(chars.get(i + 1));
            i += 1;
        }
        i += 1;
    }
    out
}

fn risky(chars: &[char], i: usize, autolinks: Autolinks) -> bool {
    match chars.get(i) {
        Some('<') => chars.get(i + 1).copied().is_some_and(tag_start),
        Some('&') => entity_like(chars.get(i + 1..).unwrap_or_default()),
        _ => autolinks == Autolinks::Escape && (www_dot(chars, i) || scheme_colon(chars, i)),
    }
}

/// Inline content holding a tag-like `<` anywhere (text, attrs, mark attrs, a page title): after a comment that
/// opens its line it would be raw HTML, so the writer moves it to the next line or guards the line.
pub(super) fn raw_unsafe(nodes: &[Node], page_title: Option<PageTitle<'_>>) -> bool {
    nodes.iter().any(|n| node_unsafe(n, page_title))
}

fn node_unsafe(n: &Node, page_title: Option<PageTitle<'_>>) -> bool {
    let text = n.text.as_deref().is_some_and(tag_like);
    let mut values = n
        .attrs
        .values()
        .chain(n.marks.iter().flat_map(|m| m.attrs.values()));
    let title = || page_title.and_then(|f| f(n.attr_str("pageId").unwrap_or_default()));
    text || values.any(value_unsafe)
        || (n.kind == "pageLink" && title().is_some_and(|t| tag_like(&t)))
}

fn value_unsafe(v: &Value) -> bool {
    match v {
        Value::String(s) => tag_like(s),
        Value::Array(a) => a.iter().any(value_unsafe),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::Object(_) => false,
    }
}
