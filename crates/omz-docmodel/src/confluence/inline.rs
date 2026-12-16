//! Inline elements: styled spans, `font`, `time`, emoticons; CSS helpers.
use super::NoteKind;
use super::colors;
use super::cx::{Cx, Fl, Item, atom, cut16, text};
use crate::attrs;
use crate::model::Mark;
use serde_json::{Value, json};

/// The value of CSS property `prop` in a `style` attribute.
pub(super) fn style_get<'a>(style: Option<&'a str>, prop: &str) -> Option<&'a str> {
    style?
        .split(';')
        .filter_map(|d| d.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case(prop))
        .map(|(_, v)| v.trim())
}

/// `text-align` → the paragraph/heading `textAlign` attr (left is the default, so null).
pub(super) fn text_align(style: Option<&str>) -> Value {
    let v = style_get(style, "text-align")
        .unwrap_or("")
        .to_ascii_lowercase();
    if ["center", "right", "justify"].contains(&v.as_str()) {
        Value::String(v)
    } else {
        Value::Null
    }
}

/// CSS that means a plain mark (pasted content often carries these instead of tags).
const STYLE_MARKS: &[(&str, &str, &str)] = &[
    ("font-weight", "bold", "bold"),
    ("font-weight", "700", "bold"),
    ("font-weight", "800", "bold"),
    ("font-weight", "900", "bold"),
    ("font-style", "italic", "italic"),
    ("text-decoration", "underline", "underline"),
    ("text-decoration", "line-through", "strike"),
];

fn style_marks(style: Option<&str>, mut fl: Fl) -> Fl {
    for (prop, value, mark) in STYLE_MARKS {
        if style_get(style, prop).is_some_and(|v| v.to_ascii_lowercase().contains(value)) {
            fl = fl.with_mark(Mark::new(mark));
        }
    }
    fl
}

pub(super) fn span(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let style = cx.dom.attr(el, "style");
    let mut fl = style_marks(style, fl.clone());
    if let Some(c) = style_get(style, "color") {
        fl = colour(cx, &fl, c, "textColor");
    }
    if let Some(c) = style_get(style, "background-color").or_else(|| style_get(style, "background"))
    {
        fl = colour(cx, &fl, c, "highlight");
    }
    cx.items(el, &fl)
}

pub(super) fn font(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let fl = match cx.dom.attr(el, "color") {
        Some(c) => colour(cx, fl, c, "textColor"),
        None => fl.clone(),
    };
    cx.items(el, &fl)
}

/// Adds a `textColor`/`highlight` mark with the nearest palette token (none for default text / white).
fn colour(cx: &mut Cx<'_>, fl: &Fl, css: &str, mark: &str) -> Fl {
    let picked = if mark == "textColor" {
        colors::text_token(css)
    } else {
        colors::bg_token(css)
    };
    let Some((token, exact)) = picked else {
        return fl.clone();
    };
    if !exact {
        cx.note_once(
            NoteKind::Lossy,
            "color.nearest",
            "colours outside the palette were mapped to the nearest token",
        );
    }
    let mut m = Mark::new(mark);
    m.attrs.insert("color".into(), Value::String(token.into()));
    fl.with_mark(m)
}

/// `<time datetime>` → `date`; without a valid date the element is dropped (its text, if any, kept).
pub(super) fn time(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let dt = cx.dom.attr(el, "datetime").map_or("", str::trim);
    if let Some(d) = dt.get(..10).filter(|d| attrs::is_date(d)) {
        vec![Item::Inline(atom("date", &[("date", json!(d))], fl))]
    } else {
        cx.invalid("time", "a date without a valid datetime was dropped");
        cx.items(el, fl)
    }
}

/// `ac:emoticon`: its Unicode fallback or hex id, a standard `:shortname:` (`tables::shortcode`), a classic
/// emoticon name; a site's own uploaded emoji (a UUID id) has no character and stays `:shortname:` text.
pub(super) fn emoticon(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let d = cx.dom;
    let fallback = d.attr(el, "ac:emoji-fallback").unwrap_or("").trim();
    let short = d
        .attr(el, "ac:emoji-shortname")
        .unwrap_or("")
        .trim()
        .trim_matches(':');
    let name = d.attr(el, "ac:name").unwrap_or("").trim();
    let label = if short.is_empty() { name } else { short };
    let id = d.attr(el, "ac:emoji-id").unwrap_or("");
    if let Some(ch) = unicode(fallback, id).or_else(|| standard(id, short, fallback)) {
        return vec![emoji(&ch, label, fl)];
    }
    if !short.is_empty() || fallback.starts_with(':') {
        cx.lossy(
            "emoji.custom",
            "a custom emoji became its :shortname: as text",
        );
        return vec![text(&format!(":{label}:"), fl)];
    }
    match super::tables::emoticon(name) {
        Some(ch) => vec![emoji(ch, name, fl)],
        None if name.is_empty() => Vec::new(),
        None => {
            cx.lossy(
                "emoji.unknown",
                "an unknown emoticon became its name as text",
            );
            vec![text(&format!(":{name}:"), fl)]
        }
    }
}

/// A standard emoji by Atlassian id or `:shortname:`; never for an uploaded one (a UUID id), whatever its name.
fn standard(id: &str, short: &str, fallback: &str) -> Option<String> {
    if id.len() == 36 && id.matches('-').count() == 4 {
        return None;
    }
    let names = id
        .starts_with("atlassian-")
        .then_some(id)
        .into_iter()
        .chain([short, fallback]);
    names
        .filter(|n| !n.is_empty())
        .find_map(super::tables::shortcode)
        .map(String::from)
}

fn emoji(ch: &str, name: &str, fl: &Fl) -> Item {
    let name = if name.is_empty() {
        Value::Null
    } else {
        Value::String(cut16(name, 64))
    };
    Item::Inline(atom(
        "emoji",
        &[("char", Value::String(cut16(ch, 32))), ("name", name)],
        fl,
    ))
}

/// The emoji character from `ac:emoji-fallback` (when it is not `:shortname:`) or from a hex `ac:emoji-id`.
fn unicode(fallback: &str, id: &str) -> Option<String> {
    if !fallback.is_empty() && !fallback.starts_with(':') && fallback.encode_utf16().count() <= 32 {
        return Some(fallback.to_string());
    }
    if id.is_empty() || id.len() > 40 {
        return None;
    }
    id.split('-')
        .map(|h| u32::from_str_radix(h, 16).ok().and_then(char::from_u32))
        .collect()
}
