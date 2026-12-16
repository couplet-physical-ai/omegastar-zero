// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! One mark span: `**…**`/`_…_`/`~~…~~` when the delimiters can open and close there, else the HTML tag.
use super::escape::{can_close, can_open};
use crate::model::Mark;
use serde_json::Value;

const TAGS: &[(&str, &str)] = &[
    ("underline", "u"),
    ("subscript", "sub"),
    ("superscript", "sup"),
];

flag! {
    /// What an italic span sits next to.
    pub(super) enum Near { Bold, Plain }
}

/// `inner` wrapped in mark `m`; `prev`/`next` are the neighbouring output characters (`None` at a line edge).
pub(super) fn span(
    m: &Mark,
    inner: &str,
    prev: Option<char>,
    next: Option<char>,
    bold_near: Near,
) -> String {
    let around = Around {
        prev,
        next,
        first: inner.chars().next(),
        last: inner.chars().next_back(),
    };
    match m.kind.as_str() {
        "bold" => around.pick(&["**", "__"], "strong", inner),
        "italic" => around.pick(
            if bold_near == Near::Bold {
                &["_"]
            } else {
                &["_", "*"]
            },
            "em",
            inner,
        ),
        "strike" => around.pick(&["~~"], "s", inner),
        "link" => link(m, inner),
        _ => tagged(m, inner),
    }
}

/// Marks that only have an HTML form; yellow is the highlight default and needs no `data-color`. A colour is a
/// palette word (lowercase letters) or it is not written.
fn tagged(m: &Mark, inner: &str) -> String {
    let word = |c: &&str| !c.is_empty() && c.chars().all(|ch| ch.is_ascii_lowercase());
    let color = m.attrs.get("color").and_then(Value::as_str).filter(word);
    let (tag, color) = match m.kind.as_str() {
        "highlight" => ("mark", color.filter(|c| *c != "yellow")),
        "textColor" => ("span", color),
        kind => match TAGS.iter().find(|(k, _)| *k == kind) {
            Some((_, t)) => (*t, None),
            None => return inner.to_string(),
        },
    };
    match color {
        Some(c) => format!("<{tag} data-color=\"{c}\">{inner}</{tag}>"),
        None => format!("<{tag}>{inner}</{tag}>"),
    }
}

struct Around {
    prev: Option<char>,
    next: Option<char>,
    first: Option<char>,
    last: Option<char>,
}

impl Around {
    fn pick(&self, delims: &[&str], tag: &str, inner: &str) -> String {
        match delims.iter().find(|d| self.fits(d)) {
            Some(d) => format!("{d}{inner}{d}"),
            None => format!("<{tag}>{inner}</{tag}>"),
        }
    }

    /// The run opens before `first` and closes after `last`, and touches no character of its own kind.
    fn fits(&self, d: &str) -> bool {
        let Some(c) = d.chars().next() else {
            return false;
        };
        let (Some(first), Some(last)) = (self.first, self.last) else {
            return false;
        };
        if [self.prev, self.next, Some(first), Some(last)].contains(&Some(c)) {
            return false;
        }
        let rule = if c == '~' { '*' } else { c };
        let prev = self.prev.unwrap_or(' ');
        let next = self.next.unwrap_or(' ');
        can_open(rule, d.len(), prev, first) && can_close(rule, d.len(), last, next)
    }
}

/// `[text](href)`.
fn link(m: &Mark, inner: &str) -> String {
    match m.attrs.get("href").and_then(Value::as_str) {
        Some(href) => format!("[{inner}]({})", dest(href)),
        None => inner.to_string(),
    }
}

/// A link destination with parentheses, angle brackets and entity-like `&` escaped.
pub(super) fn dest(href: &str) -> String {
    let mut out = String::with_capacity(href.len());
    for (i, c) in href.char_indices() {
        let entity = c == '&'
            && href
                .get(i..)
                .unwrap_or_default()
                .find(';')
                .is_some_and(|e| e > 1 && e < 34);
        if matches!(c, '(' | ')' | '<' | '>') || entity {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
