//! A by-id `replace` of a paragraph holding an unknown inline element follows the whole-page JSON rule: the element
//! stays only where the change is wholly on one side of it in both alignments; else refused, nothing written.
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
#[cfg(test)]
mod cpu_time;

use omz_docmodel::{
    BlockOp, FRAGMENT, OpError, WriteSource, apply_ops, read_y, validate, write_y_checked,
};
use serde_json::{Value, json};
use std::fmt::Write as _;
use yrs::types::xml::XmlFragment;
use yrs::{
    Doc as YDoc, GetString, ReadTxn, StateVector, Transact, Xml, XmlElementPrelim, XmlFragmentRef,
    XmlOut, XmlTextPrelim,
};

#[cfg(test)]
const ID: &str = "pe00000001";

/// A heading, then paragraph `ID` = `before` + an unknown `futureInline` element + `after`.
#[cfg(test)]
fn page(before: &str, after: &str) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut txn = y.transact_mut();
        let h = f.push_back(&mut txn, XmlElementPrelim::empty("heading"));
        h.insert_attribute(&mut txn, "blockId", "hd00000001");
        h.insert_attribute(&mut txn, "level", 2);
        h.push_back(&mut txn, XmlTextPrelim::new("Title"));
        let p = f.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        p.insert_attribute(&mut txn, "blockId", ID);
        if !before.is_empty() {
            p.push_back(&mut txn, XmlTextPrelim::new(before));
        }
        let e = p.push_back(&mut txn, XmlElementPrelim::empty("futureInline"));
        e.insert_attribute(&mut txn, "flavor", "newer");
        e.push_back(&mut txn, XmlTextPrelim::new("hidden inner"));
        if !after.is_empty() {
            p.push_back(&mut txn, XmlTextPrelim::new(after));
        }
    }
    (y, f)
}

#[cfg(test)]
mod tests {
    use super::*;
    const E: &str = "[futureInline]";

    /// The paragraph as stored: text runs, `[tag]` per element; and the element's XML (attrs and content).
    fn line(y: &YDoc, f: &XmlFragmentRef) -> (String, String) {
        let txn = y.transact();
        let Some(XmlOut::Element(p)) = f.get(&txn, 1) else {
            panic!("paragraph gone")
        };
        let (mut text, mut xml) = (String::new(), String::new());
        for c in p.children(&txn) {
            match c {
                XmlOut::Text(t) => text.push_str(&t.get_string(&txn)),
                XmlOut::Element(e) => {
                    write!(text, "[{}]", e.tag()).unwrap_or_default();
                    xml = e.get_string(&txn);
                }
                XmlOut::Fragment(_) => {}
            }
        }
        (text, xml)
    }

    fn state(y: &YDoc) -> Vec<u8> {
        y.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The whole-page JSON write of the read page with the paragraph's text set to `text`.
    fn json_write(y: &YDoc, f: &XmlFragmentRef, text: &str) -> Result<(), String> {
        let mut doc = read_y(&y.transact(), f).to_json();
        doc["content"][1]["content"] = json!([{"type": "text", "text": text}]);
        let next = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        let done = write_y_checked(&mut y.transact_mut(), f, &next, WriteSource::Json);
        done.map(drop).map_err(|e| {
            assert_eq!(e.block_ids(), [ID]);
            assert!(
                e.blocks[0].ambiguous && e.blocks[0].placeholders.is_empty(),
                "{e:?}"
            );
            e.to_string()
        })
    }

    /// The block op `replace` of the paragraph with markdown `text`.
    fn replace(y: &YDoc, f: &XmlFragmentRef, text: &str) -> Result<(), String> {
        let ops: Vec<BlockOp> =
            serde_json::from_value(json!([{"op": "replace", "block_id": ID, "markdown": text}]))
                .unwrap_or_else(|e| panic!("{e}"));
        match apply_ops(&mut y.transact_mut(), f, &ops) {
            Ok(_) => Ok(()),
            Err(e @ OpError::UnreadContent { index: 0, .. }) => {
                assert!(
                    matches!(&e, OpError::UnreadContent { block_id, .. } if block_id == ID),
                    "{e:?}"
                );
                assert!(e.to_string().contains("`futureInline`"), "{e}");
                assert_eq!(e.hint(), "delete it by id or leave it in place");
                Err(e.to_string())
            }
            Err(e) => panic!("{e:?}"),
        }
    }

    type Write = fn(&YDoc, &XmlFragmentRef, &str) -> Result<(), String>;
    const WAYS: [(&str, Write); 2] = [("json", json_write), ("replace", replace)];

    /// Both ways accept the edit and leave the element, untouched, exactly at `want`.
    fn accepted((before, after): (&str, &str), text: &str, want: &str) {
        for (way, write) in WAYS {
            let (y, f) = page(before, after);
            let (_, xml) = line(&y, &f);
            write(&y, &f, text).unwrap_or_else(|e| panic!("{way}: `{text}` refused: {e}"));
            assert_eq!(
                line(&y, &f),
                (want.to_string(), xml),
                "{way}: `{before}{E}{after}` -> `{text}`"
            );
        }
    }

    /// Both ways refuse the edit and write nothing.
    fn refused((before, after): (&str, &str), text: &str) {
        for (way, write) in WAYS {
            let (y, f) = page(before, after);
            let s0 = state(&y);
            assert!(
                write(&y, &f, text).is_err(),
                "{way}: `{before}{E}{after}` -> `{text}` not refused"
            );
            assert!(state(&y) == s0, "{way}: a refused write changed the page");
        }
    }

    /// The change ("Hello " -> "Hi") ends at the element with its right side intact in both alignments.
    #[test]
    fn hello_to_hi_keeps_the_element_after_the_change() {
        accepted(
            ("Hello ", "world and more"),
            "Hiworld and more",
            "Hi[futureInline]world and more",
        );
    }

    #[test]
    fn a_change_right_of_the_element_keeps_it_before_the_change() {
        accepted(("item ", " tail"), "item -tail", "item [futureInline]-tail");
        accepted(("hi ", " there"), "hi now", "hi [futureInline]now");
        accepted(("hi ", " there"), "yo there", "yo[futureInline] there");
    }

    /// Prefix first removes the `a` after the element, suffix first the one before: the alignments disagree.
    #[test]
    fn aa_e_a_to_aa_is_ambiguous_and_refused() {
        refused(("aa", "a"), "aa");
    }

    /// "item [E] tail" -> "item tail": either space may be the one removed, so either side may hold the element.
    #[test]
    fn space_on_either_side_removed_is_ambiguous_and_refused() {
        refused(("item ", " tail"), "item tail");
        refused(("hi ", " there"), "hi there");
    }

    #[test]
    fn an_element_at_an_edge_stays_there_when_only_its_neighbour_changes() {
        accepted(("", " there"), "x", "[futureInline]x");
        accepted(("hi ", ""), "yo", "yo[futureInline]");
    }

    #[test]
    fn a_change_around_the_element_or_an_insertion_at_it_is_refused() {
        refused(("hi ", " there"), "rewritten");
        refused(("hi ", " there"), "hi you there");
        refused(("Hello ", "world and more"), "Bye");
    }

    #[test]
    fn edits_away_from_the_element_keep_it_in_place() {
        accepted(
            ("hi ", " there"),
            "hi  there now",
            "hi [futureInline] there now",
        );
        accepted(
            ("Hello ", "world and more"),
            "Hi, hello world and more",
            "Hi, hello [futureInline]world and more",
        );
    }

    /// A whole-page write that drops the paragraph keeps it, reduced to the element, and says so.
    #[test]
    fn the_json_write_names_what_it_kept() {
        let (y, f) = page("hi ", " there");
        let mut doc: Value = read_y(&y.transact(), &f).to_json();
        if let Some(c) = doc["content"].as_array_mut() {
            c.truncate(1);
        }
        let next = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        let w = write_y_checked(&mut y.transact_mut(), &f, &next, WriteSource::Json)
            .unwrap_or_else(|e| panic!("{e}"));
        let wire = json!({"kept": [{"id": ID, "why": "unread_inline"}], "attrs_replaced": [], "deleted": []});
        assert_eq!(serde_json::to_value(&w).unwrap_or_default(), wire);
        assert_eq!(line(&y, &f).0, E);
    }

    const CSS: &str = "pcss000001";
    const RAW: &str = "position:absolute;left:0";

    /// A paragraph whose stored `textAlign` is raw CSS: it reads as the default (`Damage.attr_fixes`), not as lossy.
    fn css_page() -> (YDoc, XmlFragmentRef) {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            let p = f.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.insert_attribute(&mut txn, "blockId", CSS);
            p.insert_attribute(&mut txn, "textAlign", RAW);
            p.push_back(&mut txn, XmlTextPrelim::new("styled"));
        }
        (y, f)
    }

    fn stored_align(y: &YDoc, f: &XmlFragmentRef) -> Option<String> {
        let txn = y.transact();
        let Some(XmlOut::Element(p)) = f.get(&txn, 0) else {
            return None;
        };
        p.get_attribute(&txn, "textAlign")
            .map(|v| v.to_string(&txn))
    }

    /// The whole-page JSON write of the read page with its paragraph changed by `change`.
    fn write_css(y: &YDoc, f: &XmlFragmentRef, change: fn(&mut Value)) -> omz_docmodel::Written {
        let mut doc = read_y(&y.transact(), f).to_json();
        change(&mut doc["content"][0]);
        let next = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        write_y_checked(&mut y.transact_mut(), f, &next, WriteSource::Json)
            .unwrap_or_else(|e| panic!("{e}"))
    }

    #[test]
    fn a_write_replacing_a_stored_out_of_rule_attr_says_so() {
        let (y, f) = css_page();
        let fixes = omz_docmodel::read_full(&y.transact(), &f).damage.attr_fixes;
        assert_eq!(
            fixes.get(CSS).map(String::as_str),
            Some("attr `textAlign` reset")
        );
        let w = write_css(&y, &f, |p| {
            p["content"] = json!([{"type": "text", "text": "styled more"}]);
        });
        assert_eq!(
            w.attrs_replaced,
            [],
            "a text edit leaves the stored value alone"
        );
        assert_eq!(stored_align(&y, &f).as_deref(), Some(RAW));
        let retype: fn(&mut Value) = |p| {
            p["type"] = json!("heading");
            p["attrs"]["level"] = json!(2);
        };
        let center: fn(&mut Value) = |p| p["attrs"]["textAlign"] = json!("center");
        for change in [retype, center] {
            let (y, f) = css_page();
            let w = write_css(&y, &f, change);
            let wire = serde_json::to_value(&w).unwrap_or_default();
            assert_eq!(
                wire["attrs_replaced"],
                json!([{"id": CSS, "attr": "textAlign"}])
            );
            assert_ne!(stored_align(&y, &f).as_deref(), Some(RAW));
        }
    }

    /// 60 000 paragraphs (every thousandth holding an entityLink missing kind and id) around one unknown block, as stored.
    fn big_page() -> (YDoc, XmlFragmentRef) {
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            for i in 0..60_000 {
                let p = f.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
                p.insert_attribute(&mut txn, "blockId", format!("p{i:09}"));
                p.push_back(
                    &mut txn,
                    XmlTextPrelim::new(format!("paragraph number {i} ")),
                );
                if i % 1000 == 0 {
                    let m = p.push_back(&mut txn, XmlElementPrelim::empty("entityLink"));
                    m.insert_attribute(&mut txn, "label", "@Ana");
                }
                if i == 30_000 {
                    f.push_back(&mut txn, XmlElementPrelim::empty("futureBlock"));
                }
            }
        }
        (y, f)
    }

    /// What `Written.kept` costs: a whole-page JSON write of a 60k-block page with one word edited, checked and plain.
    #[test]
    #[ignore = "a release-mode timing of Written.kept; run by hand with --release"]
    fn kept_costs_about_one_read_on_a_60k_block_page() {
        let (y, f) = big_page();
        let clock = cpu_time::Clock::start();
        let read = omz_docmodel::read_full(&y.transact(), &f);
        let t_read = clock.elapsed();
        let mut doc = read.doc.to_json();
        doc["content"][30_001]["content"][0]["text"] = json!("paragraph edited");
        let next = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        let clock = cpu_time::Clock::start();
        let checked =
            omz_docmodel::check_unread_inline(&y.transact(), &f, &next, WriteSource::Json);
        let t_check = clock.elapsed();
        assert!(checked.is_ok(), "{checked:?}");
        let (y2, f2) = big_page();
        let clock = cpu_time::Clock::start();
        omz_docmodel::write_y(&mut y2.transact_mut(), &f2, &next);
        let t_plain = clock.elapsed();
        let clock = cpu_time::Clock::start();
        let w = write_y_checked(&mut y.transact_mut(), &f, &next, WriteSource::Json)
            .unwrap_or_else(|e| panic!("{e}"));
        let t_checked = clock.elapsed();
        assert_eq!(w.kept.len(), 1, "{:?}", w.kept);
        let kept = t_checked.saturating_sub(t_check + t_plain);
        eprintln!(
            "read_full {t_read:?}, check {t_check:?}, write_y {t_plain:?}, write_y_checked {t_checked:?}, kept ~{kept:?}"
        );
    }
}
