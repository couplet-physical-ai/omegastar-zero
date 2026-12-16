//! Element tables for the tree builder: void, raw-text, dropped elements and the implied end tags we honour.
use html5ever::tokenizer::states::RawKind;

/// Elements without content or end tag.
const VOID: &[&str] = &[
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "image", "img",
    "input", "keygen", "link", "meta", "param", "source", "track", "wbr",
];

/// Void elements that carry nothing for a document.
const IGNORED_VOID: &[&str] = &[
    "area", "base", "basefont", "bgsound", "embed", "frame", "keygen", "link", "meta", "param",
    "source", "track", "wbr",
];

/// Elements dropped with their whole subtree.
const DROPPED: &[&str] = &[
    "applet", "audio", "button", "canvas", "datalist", "frameset", "math", "meter", "object",
    "output", "progress", "select", "svg", "template", "video",
];

/// Raw-text elements: the tokenizer must read their content as text; `keep` ones become code blocks.
const RAW: &[(&str, Raw)] = &[
    ("script", Raw::Drop(RawKind::ScriptData)),
    ("style", Raw::Drop(RawKind::Rawtext)),
    ("iframe", Raw::Drop(RawKind::Rawtext)),
    ("noembed", Raw::Drop(RawKind::Rawtext)),
    ("noframes", Raw::Drop(RawKind::Rawtext)),
    ("noscript", Raw::Drop(RawKind::Rawtext)),
    ("textarea", Raw::Drop(RawKind::Rcdata)),
    ("title", Raw::Drop(RawKind::Rcdata)),
    ("xmp", Raw::Keep(RawKind::Rawtext)),
    ("plaintext", Raw::Plain),
];

#[derive(Clone, Copy)]
pub(super) enum Raw {
    Drop(RawKind),
    Keep(RawKind),
    Plain,
}

/// Start tags that close an open `<p>` (HTML "close a p element in button scope").
const CLOSES_P: &[&str] = &[
    "address",
    "article",
    "aside",
    "blockquote",
    "center",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hgroup",
    "hr",
    "li",
    "listing",
    "main",
    "menu",
    "nav",
    "ol",
    "p",
    "plaintext",
    "pre",
    "search",
    "section",
    "summary",
    "table",
    "ul",
    "xmp",
];

const SCOPE: &[&str] = &["td", "th", "table", "caption", "marquee"];
const BUTTON_SCOPE: &[&str] = &["td", "th", "table", "caption", "marquee", "button"];
const LIST_SCOPE: &[&str] = &[
    "td",
    "th",
    "table",
    "caption",
    "ul",
    "ol",
    "menu",
    "dir",
    "blockquote",
];
const DL_SCOPE: &[&str] = &["td", "th", "table", "caption", "dl"];
const TABLE: &[&str] = &["table"];
const ROW_SCOPE: &[&str] = &["tr", "table"];
const NOTHING: &[&str] = &[];

/// Start tag → (open elements it closes, elements that stop the search).
const IMPLIED: &[(&str, &[&str], &[&str])] = &[
    ("li", &["li"], LIST_SCOPE),
    ("dd", &["dd", "dt"], DL_SCOPE),
    ("dt", &["dd", "dt"], DL_SCOPE),
    ("tr", &["tr"], TABLE),
    ("td", &["td", "th"], ROW_SCOPE),
    ("th", &["td", "th"], ROW_SCOPE),
    ("tbody", &["tbody", "thead", "tfoot"], TABLE),
    ("thead", &["tbody", "thead", "tfoot"], TABLE),
    ("tfoot", &["tbody", "thead", "tfoot"], TABLE),
    ("caption", &["caption"], TABLE),
];

/// End tag → elements that stop the search for its open element.
const END_SCOPE: &[(&str, &[&str])] = &[
    ("table", NOTHING),
    ("tbody", TABLE),
    ("thead", TABLE),
    ("tfoot", TABLE),
    ("tr", TABLE),
    ("td", TABLE),
    ("th", TABLE),
    ("caption", TABLE),
    ("li", LIST_SCOPE),
    ("dd", DL_SCOPE),
    ("dt", DL_SCOPE),
];

pub(super) fn is_void(name: &str) -> bool {
    VOID.contains(&name)
}

pub(super) fn is_ignored_void(name: &str) -> bool {
    IGNORED_VOID.contains(&name)
}

pub(super) fn is_dropped(name: &str) -> bool {
    DROPPED.contains(&name)
}

/// Foreign-content roots: inside them raw-text rules do not apply.
pub(super) fn is_foreign(name: &str) -> bool {
    matches!(name, "svg" | "math")
}

pub(super) fn raw(name: &str) -> Option<Raw> {
    RAW.iter().find(|(n, _)| *n == name).map(|(_, r)| *r)
}

pub(super) fn closes_p(name: &str) -> bool {
    CLOSES_P.contains(&name)
}

pub(super) fn button_scope() -> &'static [&'static str] {
    BUTTON_SCOPE
}

pub(super) fn implied(name: &str) -> Option<(&'static [&'static str], &'static [&'static str])> {
    IMPLIED
        .iter()
        .find(|(n, _, _)| *n == name)
        .map(|(_, close, stop)| (*close, *stop))
}

pub(super) fn end_scope(name: &str) -> &'static [&'static str] {
    END_SCOPE
        .iter()
        .find(|(n, _)| *n == name)
        .map_or(SCOPE, |(_, stop)| *stop)
}

pub(super) fn is_heading(name: &str) -> bool {
    matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

/// The parser drops one newline right after these start tags.
pub(super) fn strips_lf(name: &str) -> bool {
    matches!(name, "pre" | "listing" | "textarea")
}

/// `textAlign` → `text-align`: the `data-*` name of a node attr.
pub(super) fn kebab(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}
