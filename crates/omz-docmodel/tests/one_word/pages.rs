//! The pages written back (merge tests' generator, Yjs review generator with deep spines, docs-qa's shapes), each
//! with one token planted at a random place in one text run; and the agent's write-back in each format.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use crate::{docgen, generate, qa};
use docgen::Rng;
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, Node, WriteSource, from_html_onto, from_markdown_onto,
    read_y, repair, to_html, to_markdown_with, validate, write_y, write_y_checked,
};
use serde_json::{Value, json};
use yrs::{Doc as YDoc, OffsetKind, Options, Transact, XmlFragmentRef};

/// The word the agent changes (ids are lowercase, so it occurs nowhere else) and what it writes instead.
pub(crate) const TOKEN: &str = "QzTok";
pub(crate) const EDITED: &str = "QzHit";
pub(crate) const FORMATS: [&str; 3] = ["markdown", "html", "json"];
pub(crate) const SOURCES: [&str; 3] = ["docgen", "yjs_review", "docs-qa"];

/// The page for `seed`: source `seed % 3`, repaired, with the token planted.
pub(crate) fn page(seed: u64) -> Result<Doc, String> {
    let v = match seed % 3 {
        0 => docgen::doc(seed).to_json(),
        1 => generate::Gen::new(seed, 'b').doc(),
        _ => qa::doc(seed),
    };
    let node: Node = serde_json::from_value(v).map_err(|e| e.to_string())?;
    plant(repair(node).to_json(), &mut Rng::new(seed ^ 0x0e0e_0e0e))
}

/// `v` with the token inserted at a random character boundary of a random text run (or as a new last paragraph).
pub(crate) fn plant(mut v: Value, r: &mut Rng) -> Result<Doc, String> {
    let mut runs = Vec::new();
    text_runs(&v, "", &mut runs);
    let at = (!runs.is_empty()).then(|| r.pick(&runs));
    match at.and_then(|p| v.pointer_mut(&format!("{p}/text"))) {
        Some(t) => {
            let s = t.as_str().unwrap_or_default().to_string();
            let cuts: Vec<usize> = s.char_indices().map(|(i, _)| i).chain([s.len()]).collect();
            let cut = r.pick(&cuts);
            *t = json!(format!("{}{TOKEN}{}", &s[..cut], &s[cut..]));
        }
        None => push_paragraph(&mut v),
    }
    validate(v).map_err(|e| format!("the planted page does not validate: {e}"))
}

fn push_paragraph(v: &mut Value) {
    let p = json!({"type": "paragraph", "content": [{"type": "text", "text": TOKEN}]});
    if let Some(c) = v.get_mut("content").and_then(Value::as_array_mut) {
        c.push(p);
    }
}

fn text_runs(v: &Value, at: &str, out: &mut Vec<String>) {
    if v.get("type").and_then(Value::as_str) == Some("text") {
        out.push(at.to_string());
    }
    for (i, c) in v
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        text_runs(c, &format!("{at}/content/{i}"), out);
    }
}

pub(crate) fn ydoc(utf16: bool) -> (YDoc, XmlFragmentRef) {
    let offset_kind = if utf16 {
        OffsetKind::Utf16
    } else {
        OffsetKind::Bytes
    };
    let y = YDoc::with_options(Options {
        offset_kind,
        ..Options::default()
    });
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    (y, frag)
}

/// A Yjs page holding `d`, as stored, and the page as read back.
pub(crate) fn load(d: &Doc, utf16: bool) -> (YDoc, XmlFragmentRef, Doc) {
    let (y, f) = ydoc(utf16);
    write_y(&mut y.transact_mut(), &f, d);
    let read = read_y(&y.transact(), &f);
    (y, f, read)
}

/// `d` with the token replaced: the page the edit must produce.
pub(crate) fn edited(d: &Doc) -> Result<Doc, String> {
    let json = d.to_json().to_string();
    validate(serde_json::from_str(&json.replacen(TOKEN, EDITED, 1)).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// The page as the agent reads it in `format` (markdown with block ids, default HTML, JSON).
pub(crate) fn source(read: &Doc, format: usize) -> String {
    match format {
        0 => to_markdown_with(
            read,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        ),
        1 => to_html(read, &HtmlOpts::default()),
        _ => read.to_json().to_string(),
    }
}

/// The agent's whole-page write: read in `format`, replace the token when `edit` (everywhere: HTML repeats a task's
/// text in its checkbox label and a diagram's source), write the text back.
pub(crate) fn write_back(
    y: &YDoc,
    f: &XmlFragmentRef,
    format: usize,
    edit: bool,
) -> Result<(), String> {
    let read = read_y(&y.transact(), f);
    let text = source(&read, format);
    let count = text.matches(TOKEN).count();
    if count == 0 || (count > 1 && format != 1) {
        let at: Vec<&str> = text
            .match_indices(TOKEN)
            .map(|(i, _)| around(&text, i))
            .collect();
        return Err(format!(
            "the token occurs {count} times in the {}\n{}",
            FORMATS[format],
            at.join("\n")
        ));
    }
    let text = if edit {
        text.replace(TOKEN, EDITED)
    } else {
        text
    };
    let (next, src) = match format {
        0 => (
            from_markdown_onto(&read, &text),
            WriteSource::Markdown(&text),
        ),
        1 => (from_html_onto(&read, &text), WriteSource::Html(&text)),
        _ => (json_doc(&text)?, WriteSource::Json),
    };
    write_y_checked(&mut y.transact_mut(), f, &next, src)
        .map(drop)
        .map_err(|e| format!("refused: {e:?}"))
}

/// Up to 100 bytes either side of byte `i` of `s`.
fn around(s: &str, i: usize) -> &str {
    let lo = (0..=i.saturating_sub(100))
        .rev()
        .find(|&k| s.is_char_boundary(k))
        .unwrap_or(0);
    let hi = ((i + 100).min(s.len())..=s.len())
        .find(|&k| s.is_char_boundary(k))
        .unwrap_or(s.len());
    &s[lo..hi]
}

fn json_doc(text: &str) -> Result<Doc, String> {
    validate(serde_json::from_str(text).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
