//! The inline HTML tags the dialect reads as marks: `<u>`, `<sub>`, `<sup>`, `<mark>`, `<span data-color>`,
//! `<strong>`/`<b>`, `<em>`/`<i>`, `<s>`/`<del>` and `<br>`; every other tag is literal text.
use crate::model::Mark;
use crate::schema;
use serde_json::Value;

/// Inline HTML the dialect understands.
pub(super) enum Tag {
    Open(Mark),
    Close(&'static str),
    Br,
}

/// Whitelisted tags → mark (`mark` and `span` take `data-color`).
const TAGS: &[(&str, &str)] = &[
    ("u", "underline"),
    ("sub", "subscript"),
    ("sup", "superscript"),
    ("mark", "highlight"),
    ("span", "textColor"),
    ("strong", "bold"),
    ("b", "bold"),
    ("em", "italic"),
    ("i", "italic"),
    ("s", "strike"),
    ("del", "strike"),
];

/// Parses a whitelisted tag: `<u>`, `</u>`, `<mark data-color="blue">`, `<br/>`, ...
pub(super) fn tag(s: &str) -> Option<Tag> {
    let inner = s.trim().strip_prefix('<')?.strip_suffix('>')?;
    if let Some(name) = inner.strip_prefix('/') {
        return tag_mark(name.trim()).map(Tag::Close);
    }
    let inner = inner.trim_end_matches('/').trim();
    let (name, attrs) = inner.split_once(char::is_whitespace).unwrap_or((inner, ""));
    if name.eq_ignore_ascii_case("br") && attrs.is_empty() {
        return Some(Tag::Br);
    }
    let kind = tag_mark(name)?;
    colored(kind, data_color(attrs.trim())?).map(Tag::Open)
}

/// The mark for an opening tag: `mark` may and `span` must carry a valid `data-color`; other tags carry none.
fn colored(kind: &'static str, color: Option<String>) -> Option<Mark> {
    let mut mark = Mark::new(kind);
    match (kind, color) {
        ("highlight" | "textColor", Some(c)) if color_ok(kind, &c) => {
            mark.attrs.insert("color".into(), Value::String(c));
        }
        ("textColor", _) | (_, Some(_)) => return None,
        _ => {}
    }
    Some(mark)
}

/// `c` is in the mark's colour enum.
pub(super) fn color_ok(mark: &str, c: &str) -> bool {
    let spec = schema::schema()
        .mark(mark)
        .and_then(|(_, m)| m.attr("color"));
    spec.is_some_and(|a| a.values.iter().any(|v| v == c))
}

fn tag_mark(name: &str) -> Option<&'static str> {
    TAGS.iter()
        .find(|(t, _)| t.eq_ignore_ascii_case(name))
        .map(|(_, m)| *m)
}

/// `Some(None)` without attributes, `Some(Some(color))` for exactly `data-color=...`, else `None`.
#[expect(
    clippy::option_option,
    reason = "three states: no match, a match without a value, a match with one"
)]
fn data_color(attrs: &str) -> Option<Option<String>> {
    if attrs.is_empty() {
        return Some(None);
    }
    let v = attrs
        .strip_prefix("data-color")?
        .trim_start()
        .strip_prefix('=')?
        .trim();
    let v = v.trim_matches(|c| c == '"' || c == '\'');
    let ok = !v.is_empty() && v.chars().all(|c| c.is_ascii_lowercase());
    ok.then(|| Some(v.to_string()))
}
