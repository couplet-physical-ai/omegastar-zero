// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Regressions from adversarial review 1 for the write-back and the markdown reader (findings 5, 7, 8, 10, 15),
//! each the reviewer's repro adapted to the current API.
#![expect(
    clippy::items_after_statements,
    reason = "a helper type sits next to the test that uses it"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#[cfg(test)]
mod cpu_time;

use omz_docmodel::{
    Doc, FRAGMENT, MarkdownOpts, from_markdown, from_markdown_onto, read_y, refs, to_markdown_with,
    validate, write_y,
};
use serde_json::{Value, json};
use std::time::Duration;
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

#[cfg(test)]
fn t(s: &str) -> Value {
    json!({"type": "text", "text": s})
}

#[cfg(test)]
fn doc(v: Value) -> Doc {
    validate(v).unwrap_or_else(|e| panic!("{e}"))
}

#[cfg(test)]
fn para(i: usize) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": format!("p{i:09}")}, "content": [
        t(&format!("Paragraph {i} with ")), {"type": "text", "text": "bold", "marks": [{"type": "bold"}]}, t(" text.")]})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str, c: Value) -> Value {
        json!({"type": "paragraph", "attrs": {"blockId": id}, "content": c})
    }

    fn md(d: &Doc) -> String {
        to_markdown_with(
            d,
            &MarkdownOpts {
                block_ids: true,
                ..MarkdownOpts::default()
            },
        )
    }

    fn load(v: Value) -> (YDoc, XmlFragmentRef, Doc) {
        let d = doc(v);
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &f, &d);
        let read = read_y(&y.transact(), &f);
        (y, f, read)
    }

    /// The Yjs element id of each top-level block, by block id.
    fn elements(y: &YDoc, f: &XmlFragmentRef) -> Vec<(String, String)> {
        let txn = y.transact();
        let read = read_y(&txn, f);
        let ids = read
            .blocks()
            .iter()
            .map(|b| b.block_id().unwrap_or("").to_string());
        ids.zip(f.children(&txn).map(|c| format!("{:?}", c.as_ref().id())))
            .collect()
    }

    const MARKER: &str = "\u{10FFFD}";

    #[test]
    fn finding5_private_use_characters_everywhere_round_trip() {
        let bmp: String = (0xE000u32..0xF900).filter_map(char::from_u32).collect();
        let tricky = format!("{MARKER}0{MARKER} '{MARKER}1{MARKER}' {MARKER}12{MARKER}x{MARKER}");
        let link = json!({"type": "text", "text": tricky, "marks": [{"type": "link", "attrs": {"href": format!("https://x.io/{MARKER}0{MARKER}")}}]});
        let mention = json!({"type": "mention", "attrs": {"id": "019a8f2e-7c1d-7a3b-9c2e-0123456789ac", "label": tricky}});
        let d = doc(json!({"type": "doc", "content": [
        p("puabmp0001", json!([t(&bmp)])),
        p("puamark001", json!([t(&tricky), link, mention])),
        {"type": "panel", "attrs": {"blockId": "panel00001", "kind": "tip"}, "content": [p("ppara00001", json!([t(&bmp)]))]},
        {"type": "expand", "attrs": {"blockId": "expand0001", "title": tricky}, "content": [p("epara00001", json!([t("x")]))]},
        {"type": "codeBlock", "attrs": {"blockId": "code000001", "language": "js"}, "content": [t(&format!("{tricky}\n{bmp}"))]},
        {"type": "image", "attrs": {"blockId": "image00001", "src": "https://x.io/a.png", "alt": tricky, "caption": tricky}}]}));
        let m = md(&d);
        assert_eq!(
            from_markdown(&m),
            d,
            "every block, directive and id reads back"
        );
        let next = from_markdown_onto(&d, &m.replacen("x\n", "y\n", 1));
        assert_eq!(next.blocks().len(), d.blocks().len());
        for (a, b) in next
            .blocks()
            .iter()
            .zip(d.blocks())
            .filter(|(a, _)| a.block_id() != Some("expand0001"))
        {
            assert_eq!(a, b, "untouched blocks are kept exactly");
        }
    }

    /// The reviewer's tricky blocks (`zz_review6)`: each between an edited paragraph and a panel, all kept exactly.
    #[test]
    fn tricky_blocks_survive_write_back() {
        let pua: String = (0xE000u32..0xF900).filter_map(char::from_u32).collect();
        let hb = json!({"type": "hardBreak"});
        let cases: Vec<Value> = vec![
            p("trick00001", json!([t("<!-- b:zzzzzz -->")])),
            p("trick00001", json!([t("<!-- align=center -->")])),
            p("trick00001", json!([t("a"), hb.clone(), t("===")])),
            p("trick00001", json!([t("| a |"), hb.clone(), t("| - |")])),
            p("trick00001", json!([t("<details>")])),
            p("trick00001", json!([t("[a]: https://x.io")])),
            json!({"type": "blockquote", "attrs": {"blockId": "trick00001"}, "content": [p("trick00002", json!([t("[!NOTE]"), hb, t("x")]))]}),
            json!({"type": "codeBlock", "attrs": {"blockId": "trick00001", "language": "js"}, "content": [t("```\n````\n~~~")]}),
            json!({"type": "expand", "attrs": {"blockId": "trick00001", "title": "a\"b\\c]`$\n"}, "content": [p("trick00002", json!([t("x")]))]}),
            json!({"type": "codeBlock", "attrs": {"blockId": "trick00001", "title": "a --> b"}, "content": [t("x")]}),
            p(
                "trick00001",
                json!([{"type": "mention", "attrs": {"email": "a@b.c", "label": "]{x=y}"}}]),
            ),
            p("trick00001", json!([t(&pua)])),
            p(
                "trick00001",
                json!([t(&format!(
                    "{pua}{MARKER}3{MARKER} :mention[x]{{email=a@b.c}}"
                ))]),
            ),
        ];
        for (i, tricky) in cases.into_iter().enumerate() {
            let panel = json!({"type": "panel", "attrs": {"blockId": "panel00001", "kind": "tip"}, "content": [
            p("ppara00001", json!([t("in panel "), {"type": "mention", "attrs": {"email": "ana@example.com", "label": "Ana"}}]))]});
            let (_, _, d) = load(json!({"type": "doc", "content": [
            p("edit000001", json!([t("Ship on Friday")])), tricky, panel, p("tail000001", json!([t("end")]))]}));
            let next =
                from_markdown_onto(&d, &md(&d).replacen("Ship on Friday", "Ship on Monday", 1));
            assert!(validate(next.to_json()).is_ok(), "case {i}");
            assert_eq!(
                next.blocks()[1..],
                d.blocks()[1..],
                "case {i}: untouched blocks kept exactly"
            );
        }
    }

    fn table_page() -> Value {
        let cell =
            |id: &str, s: &str| json!({"type": "tableCell", "content": [p(id, json!([t(s)]))]});
        let head =
            |id: &str, s: &str| json!({"type": "tableHeader", "content": [p(id, json!([t(s)]))]});
        json!({"type": "doc", "content": [
        p("intro00001", json!([t("intro")])),
        {"type": "table", "attrs": {"blockId": "table00001"}, "content": [
            {"type": "tableRow", "content": [head("headp00001", "Name"), head("headp00002", "Value")]},
            {"type": "tableRow", "content": [cell("cellp00001", "Alpha"), cell("cellp00002", "Beta")]}]}]})
    }

    #[test]
    fn finding7_a_pasted_block_cannot_take_a_pipe_cell_paragraph_id() {
        for (pasted, edit) in [
            ("impostor", false),
            ("Alpha", false),
            ("impostor", true),
            ("Alpha", true),
        ] {
            let (y, f, d) = load(table_page());
            let m = md(&d);
            assert!(
                !m.contains("cellp00001"),
                "pipe-table cell ids are not in markdown"
            );
            let mut edited = m.replacen(
                "<!-- b:table00001",
                &format!("<!-- b:cellp00001 -->\n{pasted}\n\n<!-- b:table00001"),
                1,
            );
            if edit {
                edited = edited.replacen("Beta", "Beth", 1);
            }
            let next = from_markdown_onto(&d, &edited);
            assert!(validate(next.to_json()).is_ok());
            assert_eq!(
                next.find_block("cellp00001"),
                d.find_block("cellp00001"),
                "{pasted}/{edit}: the cell keeps it"
            );
            let holders = next
                .blocks()
                .iter()
                .filter(|b| b.block_id() == Some("cellp00001"))
                .count();
            assert_eq!(
                holders, 0,
                "{pasted}/{edit}: the pasted paragraph got a fresh id"
            );
            write_y(&mut y.transact_mut(), &f, &next);
            assert_eq!(
                read_y(&y.transact(), &f).find_block("cellp00001"),
                d.find_block("cellp00001")
            );
        }
    }

    #[test]
    fn finding8_a_duplicated_block_never_takes_the_original_id() {
        let page = json!({"type": "doc", "content": [
        p("aaaaaa0001", json!([t("keep me")])), p("bbbbbb0001", json!([t("other")])), p("cccccc0001", json!([t("last")]))]});
        let copy = |m: &str| m.split("\n\n").next().unwrap_or_default().to_string();
        type Edit = fn(&str, &str) -> String;
        let edits: [(&str, usize, Edit); 3] = [
            ("copy at the end", 0, |m, c| format!("{m}\n{c}\n")),
            ("copy at the start", 1, |m, c| format!("{c}\n\n{m}")),
            ("copy at the end, original edited", 0, |m, c| {
                format!("{}\n{c}\n", m.replacen("keep me", "kept me", 1))
            }),
        ];
        for (label, at, edit) in edits {
            let (y, f, d) = load(page.clone());
            let before = elements(&y, &f);
            let m = md(&d);
            let next = from_markdown_onto(&d, &edit(&m, &copy(&m)));
            let ids: Vec<_> = next
                .blocks()
                .iter()
                .map(|b| (b.block_id().map(String::from), b.plain_text()))
                .collect();
            assert_eq!(ids.len(), 4, "{label}");
            assert_eq!(
                ids[at].0.as_deref(),
                Some("aaaaaa0001"),
                "{label}: the original keeps its id: {ids:?}"
            );
            assert_eq!(
                ids.iter()
                    .filter(|(id, _)| id.as_deref() == Some("aaaaaa0001"))
                    .count(),
                1,
                "{label}"
            );
            write_y(&mut y.transact_mut(), &f, &next);
            let after = elements(&y, &f);
            let el = |v: &[(String, String)], id: &str| {
                v.iter().find(|(b, _)| b == id).map(|(_, e)| e.clone())
            };
            for id in ["bbbbbb0001", "cccccc0001"] {
                assert_eq!(
                    el(&after, id),
                    el(&before, id),
                    "{label}: {id} keeps its Yjs element"
                );
            }
            if !label.contains("edited") {
                assert_eq!(
                    el(&after, "aaaaaa0001"),
                    el(&before, "aaaaaa0001"),
                    "{label}: the original keeps its element"
                );
            }
        }
    }

    #[test]
    fn finding10_write_back_of_60k_blocks_is_linear() {
        let d = doc(json!({"type": "doc", "content": (0..60_000).map(para).collect::<Vec<_>>()}));
        let start = cpu_time::Clock::start();
        let m = md(&d);
        let read = start.elapsed();
        let edited = m.replacen("Paragraph 30000 ", "Paragraph thirty thousand ", 1);
        let start = cpu_time::Clock::start();
        let next = from_markdown_onto(&d, &edited);
        let wall = start.wall();
        let took = start.assert_within("60k-block from_markdown_onto", Duration::from_secs(5));
        eprintln!(
            "60k blocks: to_markdown {read:?} CPU, from_markdown_onto {took:?} CPU ({wall:?} wall)"
        );
        let changed: Vec<_> = next
            .blocks()
            .iter()
            .zip(d.blocks())
            .filter(|(a, b)| a != b)
            .collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].0.block_id(), Some("p000030000"));
    }

    #[test]
    fn finding10_write_back_of_a_5k_row_directive_table_is_linear() {
        let cell = |s: String| json!({"type": "tableCell", "content": [{"type": "paragraph", "content": [t(&s)]}]});
        let mut rows: Vec<Value> = (0..5_000)
        .map(|i| json!({"type": "tableRow", "content": [cell(format!("r{i}")), cell(format!("b{i}")), cell(format!("c{i}"))]}))
        .collect();
        rows[0]["content"][0]["attrs"] = json!({"background": "green"});
        let d = doc(
            json!({"type": "doc", "content": [{"type": "table", "attrs": {"blockId": "table00001"}, "content": rows}]}),
        );
        let m = md(&d);
        assert!(
            m.contains("::tr"),
            "a coloured cell forces the directive form"
        );
        let start = cpu_time::Clock::start();
        let next = from_markdown_onto(&d, &m.replacen("r2500\n", "row 2500\n", 1));
        let wall = start.wall();
        let took = start.assert_within("5k-row from_markdown_onto", Duration::from_secs(3));
        eprintln!("5k-row directive table: from_markdown_onto {took:?} CPU ({wall:?} wall)");
        let row = |x: &Doc| x.blocks()[0].content[2500].clone();
        assert_ne!(row(&next), row(&d));
        assert_eq!(next.blocks()[0].content[2501], d.blocks()[0].content[2501]);
    }

    #[test]
    fn finding15_refs_dedupe_is_linear() {
        let link = |i: usize| {
            let href = format!("https://example.com/some/long/path/{}", i % 40_000);
            json!({"type": "paragraph", "content": [{"type": "text", "text": "l", "marks": [{"type": "link", "attrs": {"href": href}}]}]})
        };
        let d = doc(json!({"type": "doc", "content": (0..60_000).map(link).collect::<Vec<_>>()}));
        let start = cpu_time::Clock::start();
        let r = refs(&d);
        start.assert_within("refs dedupe", Duration::from_secs(1));
        assert_eq!(r.links.len(), 40_000);
        assert_eq!(r.links[1], "https://example.com/some/long/path/1");
    }
}
