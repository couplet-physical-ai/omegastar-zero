// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! One-word write-backs (docs-qa ONE-WORD) in markdown, HTML and JSON: the page reads as the edit, every Yjs element
//! and text run keeps its item, only the word's characters are rewritten; an unedited write changes nothing.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#[cfg(test)]
#[path = "one_word/astral.rs"]
mod astral;
#[cfg(test)]
#[path = "one_word/check.rs"]
mod check;
#[cfg(test)]
mod docgen;
#[cfg(test)]
#[path = "yjs_review/generate.rs"]
mod generate;
#[cfg(test)]
#[path = "one_word/pages.rs"]
mod pages;
#[cfg(test)]
#[path = "one_word/qa.rs"]
mod qa;

use omz_docmodel::{Doc, read_y, validate};
use pages::{FORMATS, SOURCES, TOKEN};
use proptest::prelude::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::env;
use std::fmt::Write as _;
use yrs::Transact;

/// Cases per property run (`DOCMODEL_CASES` raises it for a long run).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What one write-back did: how the page reads against the edit, and its Yjs identity.
    struct Found {
        content: Option<String>,
        lost: Vec<check::Lost>,
        chars: Vec<String>,
    }

    /// Writes `d` and makes the one-word write-back in `format`; `Err` when the write-back itself failed.
    fn one_word(d: &Doc, format: usize, utf16: bool) -> Result<Found, String> {
        let (y, f, read) = pages::load(d, utf16);
        let want = pages::edited(&read)?;
        let before = check::shot(&y, &f, utf16);
        pages::write_back(&y, &f, format, true)?;
        let got = read_y(&y.transact(), &f);
        let content = match validate(got.to_json()) {
            Err(e) => Some(format!("the read does not validate: {e}")),
            Ok(_) if got != want => Some(format!(
                "the page does not read as the edit\n{}",
                diff(&want, &got)
            )),
            Ok(_) => None,
        };
        let after = check::shot(&y, &f, utf16);
        Ok(Found {
            content,
            lost: check::lost(&before, &after),
            chars: check::deleted_chars(&before, &after),
        })
    }

    /// `one_word` as a pass/fail with a message naming the case.
    fn check_one_word(tag: &str, d: &Doc, format: usize, utf16: bool) -> Result<(), String> {
        let at = |e: String| {
            format!(
                "{tag} {}: {e}\n{}",
                FORMATS[format],
                pages::source(d, format)
            )
        };
        let found = one_word(d, format, utf16).map_err(at)?;
        let mut problems: Vec<String> = found
            .lost
            .iter()
            .map(|l| format!("{} {} ({}) got a new Yjs item", l.place, l.tag, l.path))
            .collect();
        if problems.is_empty() {
            problems = found.chars;
        }
        problems.extend(found.content);
        if problems.is_empty() {
            Ok(())
        } else {
            Err(at(problems.join("\n")))
        }
    }

    /// Writing the page back in `format` without an edit leaves the Yjs state byte for byte.
    fn check_unchanged(tag: &str, d: &Doc, format: usize, utf16: bool) -> Result<(), String> {
        let (y, f, _) = pages::load(d, utf16);
        let state = check::state(&y);
        pages::write_back(&y, &f, format, false).map_err(|e| format!("{tag}: {e}"))?;
        if check::state(&y) == state {
            Ok(())
        } else {
            Err(format!(
                "{tag} {}: an unchanged write-back changed the Yjs state",
                FORMATS[format]
            ))
        }
    }

    /// The innermost differing node of two documents (descending while both have as many children).
    fn diff(want: &Doc, got: &Doc) -> String {
        let (mut a, mut b, mut path) = (want.root(), got.root(), String::new());
        while a.content.len() == b.content.len() && a.kind == b.kind && a.attrs == b.attrs {
            let Some(k) = (0..a.content.len()).find(|&k| a.content[k] != b.content[k]) else {
                break;
            };
            write!(path, "/{k}").unwrap_or_default();
            (a, b) = (&a.content[k], &b.content[k]);
        }
        let show = |n: &omz_docmodel::Node| serde_json::to_string(n).unwrap_or_default();
        format!("at {path}\nwant {}\ngot  {}", show(a), show(b))
    }

    fn seeded(seed: u64, format: usize) -> Result<(), String> {
        let d = pages::page(seed)?;
        check_one_word(
            &format!("seed {seed} ({})", SOURCES[(seed % 3) as usize]),
            &d,
            format,
            seed % 4 < 2,
        )
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: cases(128), failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn a_one_word_markdown_write_back_keeps_every_other_item(seed in any::<u64>()) {
            let r = seeded(seed, 0);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        }

        #[test]
        fn a_one_word_html_write_back_keeps_every_other_item(seed in any::<u64>()) {
            let r = seeded(seed, 1);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        }

        #[test]
        fn a_one_word_json_write_back_keeps_every_other_item(seed in any::<u64>()) {
            let r = seeded(seed, 2);
            prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
        }

        #[test]
        fn an_unchanged_write_back_changes_nothing(seed in any::<u64>()) {
            let d = pages::page(seed).unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            for format in 0..FORMATS.len() {
                let r = check_unchanged(&format!("seed {seed}"), &d, format, seed % 4 < 2);
                prop_assert!(r.is_ok(), "{}", r.err().unwrap_or_default());
            }
        }
    }

    /// Failures of the first survey (before the merge kept edited nodes' stored parts): (seed, format, shape).
    const PINNED: [(u64, usize, &str); 5] = [
        (
            15,
            0,
            "markdown drops bold on a whitespace-only run of the edited block",
        ),
        (
            11,
            0,
            "markdown moves an edge space out of a mark in the edited block",
        ),
        (
            49,
            1,
            "HTML reads a bulletList ancestor (empty first paragraph, nested task list) as a taskList",
        ),
        (
            2_606_062_857_793_284_571,
            1,
            "HTML flattens lists past its reader's depth (46) around the edited block",
        ),
        (
            17_479_551_948_120_525_283,
            1,
            "HTML flattened a panel at depth 46 holding the edited block (reader limit 46 < 48)",
        ),
    ];

    #[test]
    fn pinned_shapes_keep_every_item() {
        for (seed, format, shape) in PINNED {
            seeded(seed, format).unwrap_or_else(|e| panic!("{shape}: {e}"));
        }
    }

    /// The HTML reader reads this bulletList (its item's paragraph empty, a task list after it) as a taskList.
    #[test]
    fn a_list_html_misreads_keeps_its_type_and_items() {
        let p = |id: &str, text: &str| json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]});
        let task = json!({"type": "taskList", "attrs": {"blockId": "tl000001"}, "content": [{"type": "taskItem",
        "attrs": {"blockId": "ti000001", "checked": false}, "content": [p("pp000002", &format!("x {TOKEN}"))]}]});
        let empty = json!({"type": "paragraph", "attrs": {"blockId": "pp000001"}});
        let item =
            json!({"type": "listItem", "attrs": {"blockId": "li000001"}, "content": [empty, task]});
        let list =
            json!({"type": "bulletList", "attrs": {"blockId": "bl000001"}, "content": [item]});
        let d = validate(json!({"type": "doc", "content": [p("pp000000", "before"), list]}))
            .unwrap_or_else(|e| panic!("{e}"));
        for format in 0..FORMATS.len() {
            check_one_word("misread list", &d, format, false).unwrap_or_else(|e| panic!("{e}"));
        }
    }

    /// A raw out-of-rule attr on an untouched block (a peer's CSS in `textAlign`, read as `Damage.attr_fixes`): a one-word
    /// write-back elsewhere keeps that block's item and leaves the raw value in Yjs exactly as stored.
    #[test]
    fn untouched_block_keeps_its_raw_fixed_attr() {
        use yrs::{GetString, Xml, XmlElementPrelim, XmlFragment, XmlOut, XmlTextPrelim};
        const CSS: &str = "left; position: fixed; inset: 0";
        for (format, name) in FORMATS.iter().enumerate() {
            let (y, f) = pages::ydoc(true);
            {
                let mut txn = y.transact_mut();
                for (id, text, align) in [
                    ("pfixed0001", "kept as is", Some(CSS)),
                    ("pedit00001", TOKEN, None),
                ] {
                    let p = f.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
                    p.insert_attribute(&mut txn, "blockId", id);
                    if let Some(a) = align {
                        p.insert_attribute(&mut txn, "textAlign", a);
                    }
                    p.push_back(&mut txn, XmlTextPrelim::new(text));
                }
            }
            let before = check::shot(&y, &f, true);
            pages::write_back(&y, &f, format, true).unwrap_or_else(|e| panic!("{name}: {e}"));
            let lost = check::lost(&before, &check::shot(&y, &f, true));
            assert!(lost.is_empty(), "{}: {} re-created", name, lost.len());
            let txn = y.transact();
            let Some(XmlOut::Element(p)) = f.get(&txn, 0) else {
                panic!("first block")
            };
            let align = p
                .get_attribute(&txn, "textAlign")
                .map(|v| v.to_string(&txn));
            assert_eq!(
                align.as_deref(),
                Some(CSS),
                "{name}: the raw value stays as stored"
            );
            assert!(
                f.get_string(&txn).contains(pages::EDITED),
                "{name}: the edit landed"
            );
        }
    }

    /// docs-qa's round 0 page with the token in place of each of its tokens, in every format.
    #[test]
    fn docs_qa_lossy_page_one_word_in_every_textblock() {
        let page = qa::lossy_doc().to_string();
        let mut failures = Vec::new();
        for n in (0..=16).filter(|n| page.contains(&format!("tokls{n} "))) {
            let v =
                serde_json::from_str(&page.replace(&format!("tokls{n} "), &format!("{TOKEN} ")))
                    .unwrap_or_default();
            let d = validate(v).unwrap_or_else(|e| panic!("tokls{n}: {e}"));
            for format in 0..FORMATS.len() {
                failures.extend(check_one_word(&format!("tokls{n}"), &d, format, n % 2 == 0).err());
                failures
                    .extend(check_unchanged(&format!("tokls{n}"), &d, format, n % 2 == 0).err());
            }
        }
        assert!(
            failures.is_empty(),
            "{} failures:\n{}",
            failures.len(),
            failures.join("\n\n")
        );
    }

    /// Tally of what write-backs re-create, per format, source and kind (run with `--ignored --nocapture`).
    #[test]
    #[ignore = "a survey of what write-backs re-create (--nocapture); no assertion"]
    fn survey_recreated_kinds() {
        let mut sv = Survey::default();
        for seed in 0..u64::from(cases(300)) {
            let Ok(d) = pages::page(seed) else { continue };
            for (format, name) in FORMATS.iter().enumerate() {
                let tag = format!("{name} {}", SOURCES[(seed % 3) as usize]);
                sv.case(seed, &tag, one_word(&d, format, seed % 4 < 2));
            }
        }
        sv.tally.iter().for_each(|(k, v)| eprintln!("{v:6}  {k}"));
        sv.examples
            .iter()
            .for_each(|(k, v)| eprintln!("\n== {k}\n{v}"));
    }

    /// Counts per finding, and the first case of each.
    #[derive(Default)]
    struct Survey {
        tally: BTreeMap<String, usize>,
        examples: BTreeMap<String, String>,
    }

    impl Survey {
        fn note(&mut self, key: String, example: impl FnOnce() -> String) {
            *self.tally.entry(key.clone()).or_default() += 1;
            self.examples.entry(key).or_insert_with(example);
        }

        fn case(&mut self, seed: u64, tag: &str, found: Result<Found, String>) {
            self.note(format!("{tag}: cases"), String::new);
            match found {
                Ok(f) => self.found(seed, tag, &f),
                Err(e) => self.note(format!("{tag}: FAILED {}", first(&e)), || {
                    format!("seed {seed}: {e}")
                }),
            }
        }

        fn found(&mut self, seed: u64, tag: &str, f: &Found) {
            if let Some(e) = &f.content {
                self.note(format!("{tag}: CONTENT {}", first(e)), || {
                    format!("seed {seed}: {e}")
                });
            }
            for l in &f.lost {
                self.note(format!("{tag}: lost {} ({})", l.tag, l.place), || {
                    format!("seed {seed} at {}", l.path)
                });
            }
            if !f.lost.is_empty() {
                self.note(format!("{tag}: cases with a lost item"), String::new);
            }
            if f.lost.is_empty() && !f.chars.is_empty() {
                self.note(
                    format!("{tag}: cases with rewritten characters only"),
                    || format!("seed {seed}"),
                );
            }
        }
    }

    fn first(e: &str) -> &str {
        e.lines().next().unwrap_or_default()
    }

    /// Astral edits through every format on Utf16 and Bytes pages never cut a surrogate pair (ahead of yrs's splice fix).
    #[test]
    fn astral_edits_never_split_a_surrogate_pair() {
        let failed = astral::every_case();
        assert!(failed.is_empty(), "{}", failed.join("\n"));
    }
}
