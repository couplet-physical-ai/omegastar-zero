//! `to_markdown` is inert: rendered with raw HTML and GFM options on, it holds only the tags and links the document
//! makes, for hostile text in every position; and it still reads back to the same document.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::unnecessary_wraps,
    reason = "generators share one signature for the strategy table"
)]
#[cfg(test)]
mod markdown_inert {
    pub(crate) mod docs;
    pub(crate) mod oracle;
    mod pinned;
}

use markdown_inert::{docs, oracle};
use omz_docmodel::{Doc, MarkdownOpts, from_markdown, to_markdown, to_markdown_with, validate};
use proptest::prelude::*;
use serde_json::Value;
use std::env;

/// Cases per property run (`DOCMODEL_CASES` raises it for a long run).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
fn doc(json: Value) -> Doc {
    validate(json).unwrap_or_else(|e| panic!("test doc must validate: {e}"))
}

/// A hostile page title for `:page[…]` labels (titles are never stored, so only inertness is checked).
#[cfg(test)]
fn hostile_title(_: &str) -> Option<String> {
    Some("<img src=x onerror=alert(1)> www.evil.example [x](javascript:alert(1))".into())
}

/// The output for every option set the server uses is inert.
#[cfg(test)]
fn all_inert(d: &Doc) -> Result<(), String> {
    let allowed = oracle::allowed(d);
    let title: &dyn Fn(&str) -> Option<String> = &hostile_title;
    let opts = [
        MarkdownOpts::default(),
        MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
        MarkdownOpts {
            block_ids: true,
            page_title: Some(title),
        },
    ];
    for o in &opts {
        let md = to_markdown_with(d, o);
        oracle::inert(&md, &allowed)
            .map_err(|e| format!("{e}\n(block ids {}) markdown:\n{md}", o.block_ids))?;
    }
    Ok(())
}

/// Pipe-table cell paragraphs get fresh ids (documented): ids of every cell paragraph are left out.
#[cfg(test)]
fn cell_ids_out(v: &mut Value, in_cell: bool) {
    let Value::Object(m) = v else { return };
    let cell = matches!(
        m.get("type").and_then(Value::as_str),
        Some("tableCell" | "tableHeader")
    );
    if in_cell && let Some(Value::Object(a)) = m.get_mut("attrs") {
        a.remove("blockId");
    }
    for c in m
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        cell_ids_out(c, cell);
    }
}

#[cfg(test)]
fn all_ids_out(v: &mut Value) {
    match v {
        Value::Object(m) => {
            m.remove("blockId");
            m.values_mut().for_each(all_ids_out);
        }
        Value::Array(a) => a.iter_mut().for_each(all_ids_out),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

/// A mention's address is never written (documented): it reads back null.
#[cfg(test)]
fn emails_out(v: &mut Value) {
    let Value::Object(m) = v else { return };
    let mention = m.get("type").and_then(Value::as_str) == Some("mention");
    if mention && let Some(Value::Object(a)) = m.get_mut("attrs") {
        a.insert("email".into(), Value::Null);
    }
    m.get_mut("content")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .for_each(emails_out);
}

/// The document as markdown should read it back: `d` without mention addresses.
#[cfg(test)]
fn want_of(d: &Doc) -> Value {
    let mut want = d.to_json();
    emails_out(&mut want);
    want
}

/// `from_markdown(to_markdown(d)) == d`: with block ids exactly (cell paragraphs aside) and the markdown a fixed
/// point, without block ids up to ids.
#[cfg(test)]
fn round_trips(d: &Doc) -> Result<(), String> {
    let ids = MarkdownOpts {
        block_ids: true,
        ..MarkdownOpts::default()
    };
    let md = to_markdown_with(d, &ids);
    let back = from_markdown(&md);
    if to_markdown_with(&back, &ids) != md {
        return Err(format!(
            "not a fixed point:\n{md}\nthen:\n{}",
            to_markdown_with(&back, &ids)
        ));
    }
    let (mut want, mut got) = (want_of(d), back.to_json());
    cell_ids_out(&mut want, false);
    cell_ids_out(&mut got, false);
    if want != got {
        return Err(format!(
            "with ids:\n want {want}\n got  {got}\nmarkdown:\n{md}"
        ));
    }
    let md = to_markdown(d);
    let (mut want, mut got) = (want_of(d), from_markdown(&md).to_json());
    all_ids_out(&mut want);
    all_ids_out(&mut got);
    if want != got {
        return Err(format!(
            "without ids:\n want {want}\n got  {got}\nmarkdown:\n{md}"
        ));
    }
    Ok(())
}

#[cfg(test)]
fn check(d: &Doc) {
    all_inert(d).unwrap_or_else(|e| panic!("{e}"));
    round_trips(d).unwrap_or_else(|e| panic!("{e}"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::test_runner::FailurePersistence;
    use proptest::test_runner::FileFailurePersistence;

    const PAYLOADS: &[&str] = &[
        "<script>alert(1)</script>",
        "<img src=x onerror=alert(1)>",
        "<img src=x onerror=alert(1)//>",
        "<svg/onload=alert(1)>",
        "<a href=\"javascript:alert(1)\">x</a>",
        "javascript:alert(1)",
        "<javascript:alert(1)>",
        "<https://evil.example>",
        "[x](javascript:alert(1))",
        "![p](javascript:alert(1))",
        "](javascript:alert(1))",
        "www.evil.example",
        "WWW.EVIL.EXAMPLE",
        "https://evil.example/p",
        "ftp://evil.example",
        "&lt;script&gt;",
        "&#60;b&#62;",
        "&amp;",
        "<!--",
        "-->",
        "--!>",
        "<!-- b:abcdefgh -->",
        "<!-- os-unknown -->",
        "<?php x ?>",
        "<![CDATA[x]]>",
        "<!DOCTYPE html>",
        "<u>",
        "</u>",
        "<br>",
        "<mark data-color=\"red\">",
        "`",
        "``",
        "$",
        "$$",
        "\\",
        "\\<b>",
        "<",
        ">",
        "&",
        "[",
        "]",
        "]:",
        ":",
        "::",
        ":::",
        ":mention[x]{email=a}",
        "{",
        "}",
        "\"",
        "'",
        "*",
        "_",
        "~~",
        "|",
        "# ",
        "- ",
        "1. ",
        "> ",
        "\u{a0}",
        "é",
        "🚀",
        " ",
        "\t",
    ];

    fn hostile() -> impl Strategy<Value = String> {
        let piece = prop_oneof![
            4 => prop::sample::select(PAYLOADS).prop_map(String::from),
            1 => "[ -~]{1,6}",
            1 => "[a-z]{1,4}",
        ];
        prop::collection::vec(piece, 1..4).prop_map(|v| v.concat())
    }

    /// Replays a random red on every later run: its seed lands in `proptest-regressions/markdown_inert.txt`.
    fn persisted() -> Option<Box<dyn FailurePersistence>> {
        let file = FileFailurePersistence::Direct("proptest-regressions/markdown_inert.txt");
        Some(Box::new(file))
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: cases(256),
            failure_persistence: persisted(),
            ..ProptestConfig::default()
        })]

        /// Hostile strings in every position: the rendered markdown is inert and reads back as the document.
        #[test]
        fn hostile_text_is_inert_everywhere(strings in prop::collection::vec(hostile(), 24)) {
            let d = validate(docs::doc(strings)).map_err(|e| TestCaseError::fail(format!("invalid test doc: {e}")))?;
            all_inert(&d).map_err(TestCaseError::fail)?;
            round_trips(&d).map_err(TestCaseError::fail)?;
        }
    }
}
