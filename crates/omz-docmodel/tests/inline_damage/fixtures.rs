// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! docs-qa's DAMAGED-DROP steps (captured on a server with docmodel d7c8c03, older than 09e52e7): the Yjs state
//! before the PUT, the PUT body, and what the server does with it now.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
use super::page::{save, ydoc};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use omz_docmodel::{Doc, WriteSource, from_markdown_onto, read_full, validate, write_y};
use serde_json::Value;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::updates::decoder::Decode;
use yrs::{Doc as YDoc, GetString, ReadTxn, Transact, Update, Xml, XmlFragmentRef};

struct Step {
    y: YDoc,
    f: XmlFragmentRef,
    body: Value,
}

fn step(raw: &str) -> Step {
    let fx: Value = serde_json::from_str(raw).unwrap_or_else(|e| panic!("fixture: {e}"));
    let bytes = B64
        .decode(fx["state_before_v1_b64"].as_str().unwrap_or_default())
        .unwrap_or_else(|e| panic!("{e}"));
    let bytes = kindless_link(bytes);
    let (y, f) = ydoc(true);
    {
        let update = Update::decode_v1(&bytes).unwrap_or_else(|e| panic!("update: {e}"));
        let mut txn = y.transact_mut();
        txn.apply_update(update)
            .unwrap_or_else(|e| panic!("apply: {e}"));
    }
    Step {
        y,
        f,
        body: fx["put_body"].clone(),
    }
}

/// Captured when d11 (`<mention id="person-ana" label="Ana">`) was unread; a label-only mention reads now, so d11
/// is re-tagged in place as a kindless `entityLink` labelled `@Ana`: still unread, still the text `@Ana`.
fn kindless_link(bytes: Vec<u8>) -> Vec<u8> {
    let swaps: [(&[u8], &[u8]); 2] = [
        (b"\x07mention(", b"\x0aentityLink("),
        (b"\x05label\x01w\x03Ana", b"\x05label\x01w\x04@Ana"),
    ];
    swaps.iter().fold(bytes, |b, (from, to)| swap(&b, from, to))
}

/// `b` with the first `from` replaced by `to` (Yjs v1 strings are length-prefixed; item clocks count no bytes).
fn swap(b: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
    match b.windows(from.len()).position(|w| w == from) {
        Some(at) => [&b[..at], to, &b[at + from.len()..]].concat(),
        None => b.to_vec(),
    }
}

/// The element stored with `qa=<qa>`: its XML string (tag, attrs, content).
fn qa(y: &YDoc, f: &XmlFragmentRef, qa: &str) -> Option<String> {
    let txn = y.transact();
    find(&txn, f, qa)
}

fn find<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F, qa: &str) -> Option<String> {
    for c in parent.children(txn) {
        let XmlOut::Element(e) = c else { continue };
        if e.get_attribute(txn, "qa")
            .is_some_and(|v| v.to_string(txn) == qa)
        {
            return Some(e.get_string(txn));
        }
        if let Some(hit) = find(txn, &e, qa) {
            return Some(hit);
        }
    }
    None
}

/// The document the server writes for the PUT body: the JSON content, or markdown onto the current read.
fn next_doc(s: &Step) -> (Doc, Option<String>) {
    let read = read_full(&s.y.transact(), &s.f);
    match s.body["format"].as_str() {
        Some("markdown") => {
            let md = s.body["content"].as_str().unwrap_or_default().to_string();
            (from_markdown_onto(&read.doc, &md), Some(md))
        }
        _ => (
            validate(s.body["content"].clone()).unwrap_or_else(|e| panic!("put body: {e}")),
            None,
        ),
    }
}

fn survives(raw: &str, id: &str, with_check: bool) {
    let s = step(raw);
    let before = qa(&s.y, &s.f, id).unwrap_or_else(|| panic!("{id} not in the fixture"));
    let (next, md) = next_doc(&s);
    if with_check {
        let source = md
            .as_deref()
            .map_or(WriteSource::Json, WriteSource::Markdown);
        save(&s.y, &s.f, &next, source).unwrap_or_else(|e| panic!("refused: {e}"));
    } else {
        write_y(&mut s.y.transact_mut(), &s.f, &next);
    }
    assert_eq!(
        qa(&s.y, &s.f, id),
        Some(before),
        "{id} was deleted or changed"
    );
}

const JSON_LOSSY_HERE: &str = include_str!("fixtures/json_lossy_here.json");
const MARKDOWN_MENTION_HERE: &str = include_str!("fixtures/markdown_mention_here.json");

#[test]
fn docs_qa_json_lossy_here_keeps_d10() {
    survives(JSON_LOSSY_HERE, "d10", true);
}

#[test]
fn docs_qa_markdown_mention_here_keeps_d11() {
    survives(MARKDOWN_MENTION_HERE, "d11", true);
}

#[test]
fn docs_qa_steps_keep_their_elements_with_write_y_alone() {
    survives(JSON_LOSSY_HERE, "d10", false);
    survives(MARKDOWN_MENTION_HERE, "d11", false);
}

/// Every element stored with a `qa` attr, as (qa, XML string), in document order.
fn all_qa(y: &YDoc, f: &XmlFragmentRef) -> Vec<(String, String)> {
    let txn = y.transact();
    let mut out = Vec::new();
    let mut stack: Vec<yrs::XmlElementRef> = f
        .children(&txn)
        .filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        })
        .collect();
    while let Some(e) = stack.pop() {
        if let Some(v) = e.get_attribute(&txn, "qa") {
            out.push((v.to_string(&txn), e.get_string(&txn)));
        }
        stack.extend(e.children(&txn).filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        }));
    }
    out.sort();
    out
}

#[test]
fn docs_qa_every_step_keeps_every_damaged_element() {
    let steps = [
        ("json_lossy_here", JSON_LOSSY_HERE),
        ("markdown_mention_here", MARKDOWN_MENTION_HERE),
        (
            "json_omega_end",
            include_str!("fixtures/json_omega_end.json"),
        ),
        (
            "markdown_alpha_one",
            include_str!("fixtures/markdown_alpha_one.json"),
        ),
        ("html_in_quote", include_str!("fixtures/html_in_quote.json")),
        ("html_item_one", include_str!("fixtures/html_item_one.json")),
    ];
    for (name, raw) in steps {
        let s = step(raw);
        let before = all_qa(&s.y, &s.f);
        assert!(!before.is_empty(), "{name}: no qa elements");
        let read = read_full(&s.y.transact(), &s.f);
        let body = s.body["content"].as_str().unwrap_or_default().to_string();
        let (next, source) = match s.body["format"].as_str() {
            Some("markdown") => (
                from_markdown_onto(&read.doc, &body),
                WriteSource::Markdown(&body),
            ),
            Some("html") => (
                omz_docmodel::from_html_onto(&read.doc, &body),
                WriteSource::Html(&body),
            ),
            _ => (next_doc(&s).0, WriteSource::Json),
        };
        save(&s.y, &s.f, &next, source).unwrap_or_else(|e| panic!("{name}: refused: {e}"));
        assert_eq!(
            all_qa(&s.y, &s.f),
            before,
            "{name}: a damaged element changed"
        );
    }
}
