// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Shared helpers: fixtures, conversion with validation, tree queries, and the "no text lost" check.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use omz_docmodel::{
    ConfluenceCtx, Imported, Node, NoteKind, RefKind, from_confluence_storage, to_text, validate,
};
use std::fmt::Write as _;
use std::fs;

pub(crate) const DIR: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/confluence_fixtures/storage"
);

pub(crate) fn ctx() -> ConfluenceCtx {
    ConfluenceCtx {
        space_key: "WT".into(),
        content_id: "100200999".into(),
        site_base: "https://widgetco.atlassian.net/wiki".into(),
        ..ConfluenceCtx::default()
    }
}

/// Every `NN-name.xhtml` fixture as (file stem, body), in order.
pub(crate) fn fixtures() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = fs::read_dir(DIR)
        .unwrap_or_else(|e| panic!("fixtures dir: {e}"))
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "xhtml"))
        .map(|p| {
            let stem = p
                .file_stem()
                .map_or_default(|s| s.to_string_lossy().into_owned());
            let body = fs::read_to_string(&p).unwrap_or_else(|e| panic!("{stem}: {e}"));
            (stem, body)
        })
        .collect();
    out.sort();
    out
}

pub(crate) fn fixture(prefix: &str) -> String {
    fixtures()
        .into_iter()
        .find(|(n, _)| n.starts_with(prefix))
        .map_or_else(|| panic!("{prefix}"), |(_, b)| b)
}

/// Converts fixture `prefix`, checks it validates (and is a fixed point of validate), no text is lost and no
/// note carries the sentinel.
pub(crate) fn convert(prefix: &str) -> Imported {
    let body = fixture(prefix);
    let imp = from_confluence_storage(&body, &ctx());
    let again =
        validate(imp.doc.to_json()).unwrap_or_else(|e| panic!("{prefix} must validate: {e}"));
    assert_eq!(
        again, imp.doc,
        "{prefix}: validate changed the converted doc"
    );
    assert_no_text_lost(prefix, &body, &imp);
    assert!(
        !format!("{:?}", imp.notes).contains("Zorblax"),
        "{prefix}: sentinel in notes"
    );
    imp
}

/// All nodes, pre-order.
pub(crate) fn all(imp: &Imported) -> Vec<&Node> {
    let mut out = Vec::new();
    let mut stack = vec![imp.doc.root()];
    while let Some(n) = stack.pop() {
        out.push(n);
        stack.extend(n.content.iter().rev());
    }
    out
}

pub(crate) fn of<'a>(imp: &'a Imported, kind: &str) -> Vec<&'a Node> {
    all(imp).into_iter().filter(|n| n.kind == kind).collect()
}

pub(crate) fn top_kinds(imp: &Imported) -> Vec<&str> {
    imp.doc.blocks().iter().map(|b| b.kind.as_str()).collect()
}

pub(crate) fn attr<'a>(n: &'a Node, k: &str) -> &'a serde_json::Value {
    n.attrs.get(k).unwrap_or(&serde_json::Value::Null)
}

pub(crate) fn s<'a>(n: &'a Node, k: &str) -> &'a str {
    attr(n, k).as_str().unwrap_or("")
}

pub(crate) fn has_note(imp: &Imported, kind: NoteKind, name: &str) -> bool {
    imp.notes.iter().any(|n| n.kind == kind && n.name == name)
}

pub(crate) fn count_notes(imp: &Imported, kind: NoteKind) -> usize {
    imp.notes.iter().filter(|n| n.kind == kind).count()
}

/// Text nodes carrying a mark of `mark` kind, joined.
pub(crate) fn marked(imp: &Imported, mark: &str) -> Vec<String> {
    of(imp, "text")
        .iter()
        .filter(|t| t.marks.iter().any(|m| m.kind == mark))
        .filter_map(|t| t.text.clone())
        .collect()
}

pub(crate) fn mark_attr(n: &Node, mark: &str, key: &str) -> Option<String> {
    n.marks
        .iter()
        .find(|m| m.kind == mark)
        .and_then(|m| m.attrs.get(key))
        .and_then(|v| v.as_str())
        .map(String::from)
}

pub(crate) fn page_title(k: &RefKind) -> Option<&str> {
    match k {
        RefKind::Page { title, .. } => title.as_deref(),
        RefKind::Attachment { .. }
        | RefKind::User { .. }
        | RefKind::Space { .. }
        | RefKind::WikiUrl { .. } => None,
    }
}

/// Elements whose text is not body text (parameters, template placeholders, ADF duplicates, task metadata).
const HIDDEN: &[&str] = &[
    "ac:parameter",
    "ac:placeholder",
    "ac:adf-fallback",
    "ac:adf-attribute",
    "ac:task-id",
    "ac:task-uuid",
    "ac:task-status",
];

/// Every word of the fixture's visible text appears in the doc's text, an attr or a ref text.
pub(crate) fn assert_no_text_lost(name: &str, body: &str, imp: &Imported) {
    let mut hay = to_text(&imp.doc);
    for n in all(imp) {
        for v in n.attrs.values().filter_map(|v| v.as_str()) {
            hay.push(' ');
            hay.push_str(v);
        }
    }
    for r in &imp.refs {
        write!(hay, " {} {:?}", r.text.as_deref().unwrap_or(""), r.kind).unwrap_or_default();
    }
    let words = visible_words(body);
    assert!(
        words.len() > 5 || body.len() < 200,
        "{name}: the word check must see the body"
    );
    for w in words {
        assert!(hay.contains(&w), "{name}: word {w:?} lost");
    }
}

fn visible_words(body: &str) -> Vec<String> {
    let text = strip(body);
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
        .map(String::from)
        .collect()
}

/// A rough tag stripper: keeps CDATA text, drops comments, tags and HIDDEN elements, decodes basic entities.
fn strip(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    let mut hidden: Vec<String> = Vec::new();
    while !rest.is_empty() {
        if let Some(r) = rest.strip_prefix("<![CDATA[") {
            let end = r.find("]]>").unwrap_or(r.len());
            if hidden.is_empty() {
                out.push_str(&r[..end]);
            }
            rest = r.get(end + 3..).unwrap_or("");
        } else if let Some(r) = rest.strip_prefix("<!--") {
            rest = r.find("-->").and_then(|e| r.get(e + 3..)).unwrap_or("");
        } else if rest.starts_with('<') {
            let end = rest.find('>').map_or(rest.len(), |e| e + 1);
            track_hidden(&rest[..end], &mut hidden);
            out.push(' ');
            rest = &rest[end..];
        } else {
            let end = rest.find('<').unwrap_or(rest.len());
            if hidden.is_empty() {
                out.push_str(&decode(&rest[..end]));
            }
            rest = &rest[end..];
        }
    }
    out
}

fn track_hidden(tag: &str, hidden: &mut Vec<String>) {
    let inner = tag.trim_start_matches('<').trim_end_matches('>');
    let closing = inner.starts_with('/');
    let name = inner
        .trim_start_matches('/')
        .split([' ', '/'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if closing {
        if hidden.last() == Some(&name) {
            hidden.pop();
        }
    } else if (HIDDEN.contains(&name.as_str()) || !hidden.is_empty()) && !inner.ends_with('/') {
        hidden.push(name);
    }
}

fn decode(t: &str) -> String {
    let t = t
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"");
    let mut out = String::new();
    let mut rest = t.as_str();
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let after = &rest[i..];
        let end = after.find(';').filter(|e| {
            *e < 12
                && after[1..*e]
                    .chars()
                    .all(|c| c.is_alphanumeric() || c == '#')
        });
        if let Some(e) = end {
            out.push(' ');
            rest = &after[e + 1..];
        } else {
            out.push('&');
            rest = &after[1..];
        }
    }
    out.push_str(rest);
    out
}
