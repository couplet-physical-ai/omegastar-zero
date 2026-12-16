//! Astral edits (emoji, ZWJ, flags, skin tones, CJK ext B) by whole-page write-back on Utf16/Bytes pages: stored text
//! is the request, no U+FFFD, and a UTF-16 peer replaying the write's update reads the same (no cut inside a pair).
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
use crate::pages::{FORMATS, source, ydoc};
use omz_docmodel::{
    Doc, WriteSource, from_html_onto, from_markdown_onto, read_y, validate, write_y,
    write_y_checked,
};
use serde_json::json;
use yrs::updates::decoder::Decode;
use yrs::{GetString, OffsetKind, Options, ReadTxn, StateVector, Transact, Update};

/// (stored, requested): each pair differs inside one astral character's UTF-16 low half or around it.
pub(crate) const CASES: [(&str, &str); 9] = [
    ("a😀b", "a😁b"),
    ("x👨\u{200d}👩\u{200d}👧y", "x👨\u{200d}👩\u{200d}👦y"),
    ("🇺🇸 flag", "🇺🇦 flag"),
    ("𠀀𠀁", "𠀀𠀂"),
    ("ok 👍🏻", "ok 👍🏿"),
    ("😀", "plain"),
    ("plain", "😀"),
    ("é😀", "é😀😀"),
    ("😀😀😀", "😀😁😀"),
];

fn page(text: &str) -> Doc {
    let p = |id: &str, t: &str| json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": t}]});
    let bold = json!({"type": "paragraph", "attrs": {"blockId": "astralb01x"}, "content": [
        {"type": "text", "text": "lead 🎉 "}, {"type": "text", "text": text, "marks": [{"type": "bold"}]}]});
    validate(json!({"type": "doc", "content": [p("astralp01x", text), bold]}))
        .unwrap_or_else(|e| panic!("{e}"))
}

/// The agent's write-back of `read` in `format` with every `old` replaced by `new`.
fn write_back(
    y: &yrs::Doc,
    f: &yrs::XmlFragmentRef,
    format: usize,
    (old, new): (&str, &str),
) -> Result<(), String> {
    let read = read_y(&y.transact(), f);
    let text = source(&read, format).replace(old, new);
    let (next, src) = match format {
        0 => (
            from_markdown_onto(&read, &text),
            WriteSource::Markdown(&text),
        ),
        1 => (from_html_onto(&read, &text), WriteSource::Html(&text)),
        _ => (
            validate(serde_json::from_str(&text).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?,
            WriteSource::Json,
        ),
    };
    write_y_checked(&mut y.transact_mut(), f, &next, src)
        .map(drop)
        .map_err(|e| format!("{e:?}"))
}

/// The page as a UTF-16 peer reads it after replaying `delta` on the old state `before`.
pub(crate) fn peer_reads(before: &[u8], delta: &[u8]) -> Doc {
    let peer = yrs::Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    });
    let f = peer.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
    {
        let mut txn = peer.transact_mut();
        for u in [before, delta] {
            txn.apply_update(Update::decode_v1(u).unwrap_or_else(|e| panic!("{e}")))
                .unwrap_or_else(|e| panic!("{e}"));
        }
    }
    read_y(&peer.transact(), &f)
}

pub(crate) fn run(old: &str, new: &str, format: usize, utf16: bool) -> Result<(), String> {
    let (y, f) = ydoc(utf16);
    write_y(&mut y.transact_mut(), &f, &page(old));
    let (sv, before) = {
        let txn = y.transact();
        (
            txn.state_vector(),
            txn.encode_state_as_update_v1(&StateVector::default()),
        )
    };
    write_back(&y, &f, format, (old, new))?;
    let want = page(new);
    let got = read_y(&y.transact(), &f);
    if got.root().plain_text() != want.root().plain_text() {
        return Err(format!(
            "reads {:?}, asked {:?}",
            got.root().plain_text(),
            want.root().plain_text()
        ));
    }
    let stored = f.get_string(&y.transact());
    let delta = y.transact().encode_state_as_update_v1(&sv);
    let peer = peer_reads(&before, &delta);
    match () {
        () if stored.contains('\u{fffd}') => Err(format!("U+FFFD stored: {stored}")),
        () if peer != got => Err(format!(
            "a UTF-16 peer replaying the write reads {:?}",
            peer.to_json()
        )),
        () => Ok(()),
    }
}

pub(crate) fn every_case() -> Vec<String> {
    let mut failed = Vec::new();
    for (old, new) in CASES {
        for (format, name) in FORMATS.iter().enumerate() {
            for utf16 in [true, false] {
                if let Err(e) = run(old, new, format, utf16) {
                    failed.push(format!("{old:?} → {new:?} {name} utf16={utf16}: {e}"));
                }
            }
        }
    }
    failed
}
