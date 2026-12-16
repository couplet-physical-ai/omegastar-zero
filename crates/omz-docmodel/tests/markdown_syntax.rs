// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The markdown dialect's syntax: output snapshots, escaping, raw HTML, hostile input and output stability.
#![expect(
    clippy::unnecessary_wraps,
    reason = "generators share one signature for the strategy table"
)]
use omz_docmodel::{
    Doc, MarkdownOpts, Node, from_markdown, to_markdown, to_markdown_with, validate,
};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::env;
use std::fmt::Write as _;
use std::time::{Duration, Instant};

#[cfg(test)]
fn doc(json: Value) -> Doc {
    validate(json).unwrap_or_else(|e| panic!("test doc must validate: {e}"))
}

#[cfg(test)]
fn depth(n: &Node) -> usize {
    1 + n.content.iter().map(depth).max().unwrap_or(0)
}

/// Cases per property run (`DOCMODEL_CASES` raises it for a soak).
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
    use proptest::test_runner::FailurePersistence;
    use proptest::test_runner::FileFailurePersistence;

    fn with_ids() -> MarkdownOpts<'static> {
        MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        }
    }

    /// `from_markdown` output must pass strict validation (required attrs, URLs, content).
    fn checked(md: &str) -> Doc {
        let d = from_markdown(md);
        validate(d.to_json())
            .unwrap_or_else(|e| panic!("from_markdown made an invalid doc: {e}\n{md}"));
        d
    }

    // ---- 5. readability snapshots ----

    const AGENT_MD: &str = "# Plan\n\n- one\n- two\n  1. nested\n\n| Name | Qty |\n|:--|--:|\n| bolt | 4 |\n\n:::panel{kind=warning}\nCareful with **torque**\n:::\nHi :mention[Ana Ruiz]{email=ana@example.com}, see :page[Old title]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}.\n";

    #[test]
    fn snapshot_heading_list_table_panel_mention() {
        let expect = "# Plan\n\n- one\n- two\n  1. nested\n\n| Name | Qty |\n| :-- | --: |\n| bolt | 4 |\n\n:::panel{kind=warning}\nCareful with **torque**\n:::\n\nHi :mention[Ana Ruiz], see :page[]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}.\n";
        assert_eq!(to_markdown(&checked(AGENT_MD)), expect);
        let titled = |id: &str| {
            (id == "019a8f2e-7c1d-7a3b-9c2e-0123456789ab").then(|| "Q3 Plan".to_string())
        };
        let opts = MarkdownOpts {
            page_title: Some(&titled),
            ..MarkdownOpts::default()
        };
        assert!(
            to_markdown_with(&checked(AGENT_MD), &opts)
                .contains(":page[Q3 Plan]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}")
        );
    }

    #[test]
    fn snapshot_block_ids_and_hidden_attrs() {
        let d = doc(json!({"type": "doc", "content": [
            {"type": "heading", "attrs": {"blockId": "h1aaaaaaaa", "level": 2}, "content": [{"type": "text", "text": "Goals"}]},
            {"type": "paragraph", "attrs": {"blockId": "p1aaaaaaaa", "textAlign": "center"}, "content": [{"type": "text", "text": "Centered"}]},
            {"type": "taskList", "attrs": {"blockId": "tl1aaaaaaa"}, "content": [
                {"type": "taskItem", "attrs": {"blockId": "ti1aaaaaaa", "checked": false}, "content": [
                    {"type": "paragraph", "attrs": {"blockId": "p2aaaaaaaa"}, "content": [{"type": "text", "text": "Ship"}]}]}]},
            {"type": "orderedList", "attrs": {"blockId": "ol1aaaaaaa", "start": 3, "type": "a"}, "content": [
                {"type": "listItem", "attrs": {"blockId": "li1aaaaaaa"}, "content": [
                    {"type": "paragraph", "attrs": {"blockId": "p3aaaaaaaa"}, "content": [{"type": "text", "text": "Third"}]}]}]},
            {"type": "paragraph", "attrs": {"blockId": "p4aaaaaaaa"}}
        ]}));
        let with = "<!-- b:h1aaaaaaaa -->\n## Goals\n\n<!-- b:p1aaaaaaaa align=center -->\nCentered\n\n<!-- b:tl1aaaaaaa -->\n- [ ] <!-- b:ti1aaaaaaa b:p2aaaaaaaa --> Ship\n\n<!-- b:ol1aaaaaaa type=a -->\n3. <!-- b:li1aaaaaaa b:p3aaaaaaaa --> Third\n\n<!-- b:p4aaaaaaaa -->\n&nbsp;\n";
        assert_eq!(to_markdown_with(&d, &with_ids()), with);
        let without = "## Goals\n\n<!-- align=center -->\nCentered\n\n- [ ] Ship\n\n<!-- type=a -->\n3. Third\n\n&nbsp;\n";
        assert_eq!(to_markdown(&d), without);
        assert_eq!(checked(with), d, "ids and hidden attrs come back");
    }

    #[test]
    fn snapshot_directives_and_atoms() {
        let md = ":::::columns\n::::column{width=40}\n:::expand{title=\"Read me\"}\nx :date[2026-11-13] :status[Done]{tone=success} :emoji[🚀]{name=rocket} $x^2$\n:::\n::::\n\n:::column\n::toc{minLevel=1 maxLevel=3}\n:::\n:::::\n";
        assert_eq!(to_markdown(&checked(md)), md);
        let short = checked(
            "I :rocket: it :nope: <u>u</u> <sub>2</sub> <mark>m</mark> <span data-color=\"red\">r</span>",
        );
        let expect = "I :emoji[🚀]{name=rocket} it :nope: <u>u</u> <sub>2</sub> <mark>m</mark> <span data-color=\"red\">r</span>\n";
        assert_eq!(to_markdown(&short), expect);
    }

    // ---- escaping: contextual and minimal ----

    /// A textblock's text with hard breaks as newlines.
    fn lines(n: &Node) -> String {
        n.content
            .iter()
            .map(|c| {
                if c.kind == "hardBreak" {
                    "\n".to_string()
                } else {
                    c.plain_text()
                }
            })
            .collect()
    }

    #[test]
    fn escaping_is_minimal_and_round_trips() {
        let cases = [
            (
                "2 * 3 * 4 and snake_case and AT&T",
                "2 * 3 * 4 and snake_case and AT&T",
            ),
            ("a*b*c", "a\\*b\\*c"),
            ("literal &amp; entity", "literal \\&amp; entity"),
            (":::panel", "\\:::panel"),
            ("costs $5", "costs $5"),
            ("$5 and $10", "\\$5 and \\$10"),
            ("<u>not a tag</u>", "\\<u>not a tag\\</u>"),
            ("<!-- b:abcdefgh -->", "\\<!-- b:abcdefgh -->"),
            ("# not a heading", "\\# not a heading"),
            ("1. not a list", "1\\. not a list"),
            ("[x](not a link)", "\\[x](not a link)"),
            (
                ":mention[x]{email=a} and :rocket:",
                "\\:mention\\[x]{email=a} and \\:rocket:",
            ),
            ("  indented", "&#32; indented"),
            ("C:\\path", "C:\\path"),
            ("`tick`", "\\`tick\\`"),
        ];
        for (text, md) in cases {
            let d = doc(
                json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]}),
            );
            assert_eq!(to_markdown(&d), format!("{md}\n"), "writing {text:?}");
            let back = checked(md);
            assert_eq!(back.blocks()[0].plain_text(), text, "reading {md:?}");
        }
    }

    #[test]
    fn text_that_looks_like_a_link_definition_keeps_its_paragraph() {
        let link = json!([{"type": "text", "text": "]:", "marks": [{"type": "link", "attrs": {"href": "https://x.io"}}, {"type": "code"}]}]);
        let d = doc(json!({"type": "doc", "content": [{"type": "paragraph", "content": link}]}));
        assert_eq!(to_markdown(&d), "<!-- indent=0 --> [`]:`](https://x.io)\n");
        assert_eq!(
            checked(&to_markdown(&d)).blocks()[0].content,
            d.blocks()[0].content
        );
    }

    #[test]
    fn raw_html_and_unknown_directives_stay_text() {
        let d =
            checked("<div onclick=\"x()\">\nhi\n</div>\n\n:::spoiler\nx\n:::\n\n::widget{a=1}\n");
        let texts: Vec<String> = d.blocks().iter().map(lines).collect();
        assert_eq!(
            texts,
            [
                "<div onclick=\"x()\">\nhi\n</div>",
                ":::spoiler x",
                ":::",
                "::widget{a=1}"
            ]
        );
        let md = to_markdown(&d);
        assert_eq!(to_markdown(&from_markdown(&md)), md);
    }

    #[test]
    fn agents_may_skip_blank_lines_around_fences() {
        let d = checked(
            ":::panel{kind=tip}\n- a\n- b\n:::\n> q\n:::expand\n| a |\n| - |\n| 1 |\n:::\ntail",
        );
        let kinds: Vec<&str> = d.blocks().iter().map(|b| b.kind.as_str()).collect();
        assert_eq!(kinds, ["panel", "blockquote", "expand", "paragraph"]);
        assert_eq!(d.blocks()[0].content[0].kind, "bulletList");
        assert_eq!(d.blocks()[2].content[0].kind, "table");
    }

    // ---- 4. hostile input ----

    /// Parses, validates and re-renders `md` within a budget only a quadratic blowup would exceed (debug: ~2.5 s max).
    fn survives(label: &str, md: &str) -> Doc {
        let t = Instant::now();
        let d = checked(md);
        let out = to_markdown(&d);
        let again = to_markdown(&from_markdown(&out));
        let took = t.elapsed();
        assert!(
            took < Duration::from_secs(10),
            "{label}: {took:?} for {} bytes",
            md.len()
        );
        assert_eq!(again, out, "{label}: output is a fixed point");
        d
    }

    #[test]
    fn deep_nesting_is_flattened_not_fatal() {
        let quote_lines = (1..=1000).fold(String::new(), |mut out, i| {
            writeln!(out, "{} x", ">".repeat(i)).unwrap_or_default();
            out
        });
        let cases = [
            ("quotes", format!("{}x", "> ".repeat(10_000))),
            ("bullets", format!("{}x", "- ".repeat(10_000))),
            ("ordered", format!("{}x", "1. ".repeat(10_000))),
            (
                "fences",
                format!(
                    "{}x\n{}",
                    ":::panel\n".repeat(10_000),
                    ":::\n".repeat(10_000)
                ),
            ),
            ("mixed", format!("{}x", "> - 1. ".repeat(3_000))),
            ("quote lines", quote_lines),
        ];
        for (label, md) in cases {
            let d = survives(label, &md);
            assert!(
                depth(d.root()) <= omz_docmodel::MAX_DEPTH,
                "{label} too deep"
            );
            assert!(d.root().plain_text().contains('x'), "{label} kept its text");
        }
    }

    #[test]
    fn big_inputs_stay_linear() {
        let mut table = String::from("| n | name |\n| --- | --- |\n");
        for i in 0..5_000 {
            writeln!(table, "| {i} | row *{i}* |").unwrap_or_default();
        }
        let cases = [
            (
                "1 MB of prose",
                "lorem ipsum dolor sit amet ".repeat(40_000),
            ),
            (
                "1 MB of syntax",
                "a *b _c [d `e $f :g <h &i ~j |k \\l :date[ :::\n".repeat(20_000),
            ),
            ("open labels", ":date[".repeat(100_000)),
            ("many atoms", ":date[2026-11-13] :rocket: ".repeat(20_000)),
            ("5 000-row table", table),
        ];
        for (label, md) in cases {
            let d = survives(label, &md);
            assert!(!d.blocks().is_empty(), "{label}");
        }
        let rows = survives(
            "table",
            &format!("| a |\n| - |\n{}", "| x |\n".repeat(5_000)),
        );
        assert_eq!(rows.blocks()[0].content.len(), 5_001);
    }

    fn urls(n: &Node, out: &mut Vec<String>) {
        let attr_urls = ["href", "src", "url"]
            .into_iter()
            .filter_map(|k| n.attr_str(k));
        let mark_urls = n
            .marks
            .iter()
            .filter_map(|m| m.attrs.get("href").and_then(Value::as_str));
        out.extend(attr_urls.chain(mark_urls).map(String::from));
        n.content.iter().for_each(|c| urls(c, out));
    }

    #[test]
    fn unsafe_urls_are_dropped_and_attrs_stay_data() {
        let md = "[x](javascript:alert(1)) ![pic](data:image/png;base64,AAAA) :mention[x]{email=\"<script>\"} [ok](https://x.io)\n\n::embed{url=\"javascript:alert(1)\"}\n\n::image{src=\"data:x\" alt=a}\n\n::card{url=\" https://ok.io/ \"}\n";
        let d = survives("unsafe", md);
        let mut found = Vec::new();
        urls(d.root(), &mut found);
        assert_eq!(found, ["https://x.io", "https://ok.io/"]);
        let p = &d.blocks()[0];
        assert!(
            p.content
                .iter()
                .any(|n| n.kind == "mention" && n.attr_str("email") == Some("<script>"))
        );
        assert!(
            p.plain_text().starts_with("x pic "),
            "the unsafe link and image keep their text"
        );
        let inner = survives("inner", "::card{url=\"https://ok.io/a b\"}\n");
        let mut found = Vec::new();
        urls(inner.root(), &mut found);
        assert!(
            found.is_empty(),
            "an inner ASCII space is refused, never trimmed or repaired: {found:?}"
        );
    }

    fn hrefs(md: &str) -> Vec<String> {
        let mut found = Vec::new();
        urls(survives(md, md).root(), &mut found);
        found
    }

    // One rule for every reader: ASCII whitespace and U+00A0 at a destination's edges are trimmed, the rest is stored as
    // written; an inner no-break space is refused by the URL rule and the link's text stays.
    #[test]
    fn nbsp_at_a_destination_edge_is_trimmed_and_inside_refused() {
        assert_eq!(
            hrefs("[t](https://ok.io/\u{a0})\n"),
            ["https://ok.io/"],
            "trailing"
        );
        assert_eq!(
            hrefs("[l](\u{a0}https://ok.io/)\n"),
            ["https://ok.io/"],
            "leading"
        );
        let inner = checked("[i](https://ok.io/a\u{a0}b)\n");
        let mut found = Vec::new();
        urls(inner.root(), &mut found);
        assert!(
            found.is_empty(),
            "inner: refused, never encoded or repaired: {found:?}"
        );
        assert_eq!(
            inner.blocks()[0].plain_text(),
            "i",
            "inner: the link's text stays"
        );
    }

    #[test]
    fn an_encoded_destination_is_never_encoded_twice() {
        for href in [
            "https://ok.io/%C2%A0",
            "https://ok.io/100%25",
            "https://ok.io/%25C2%25A0",
        ] {
            assert_eq!(hrefs(&format!("[x]({href})\n")), [href], "{href}");
        }
    }

    #[test]
    fn a_control_or_ascii_space_in_a_destination_is_not_repaired() {
        let space = checked("[x](https://ok.io/a b)\n");
        let mut found = Vec::new();
        urls(space.root(), &mut found);
        assert!(
            found.is_empty() && space.blocks()[0].plain_text().contains("https://ok.io/a b"),
            "{:?}",
            space.to_json()
        );
        let ctl = checked("[x](https://ok.io/a\u{1}b)\n");
        let mut found = Vec::new();
        urls(ctl.root(), &mut found);
        assert!(
            found.is_empty(),
            "a control character is never encoded into a link: {found:?}"
        );
    }

    // Soak of 1fae61ea: the scanner's first parse read a directive line as paragraph text, so what cannot interrupt a
    // paragraph (an ordered list not at 1, an empty item, indented code, a definition, HTML kind 7) misread after it.
    const AFTER_A_DIRECTIVE: [&str; 13] = [
        "11. x\n\n    ::toc\n",
        "10. ::toc\n",
        "2. x\n\n    ::toc\n",
        "0. x\n\n    ::toc\n",
        "7) x\n\n    ::toc\n",
        "*\n  a\n\n    ::toc\n",
        "-\n  a\n\n    ::toc\n",
        "    a :rocket: b\n\n::toc\n",
        "    ::toc\n",
        "[a]: https://x.io\n\n[a]\n",
        "<x-y>\n::toc\n\n::toc\n",
        "===\n\n::toc\n",
        "> 11. x\n>\n>     ::toc\n",
    ];

    /// The top-level nodes `md` reads as, without block ids.
    fn nodes(md: &str) -> Vec<Value> {
        let mut v = checked(md).to_json();
        strip_ids(&mut v);
        v.get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    fn strip_ids(v: &mut Value) {
        match v {
            Value::Object(m) => {
                m.get_mut("attrs")
                    .and_then(Value::as_object_mut)
                    .map(|a| a.remove("blockId"));
                m.values_mut().for_each(strip_ids);
            }
            Value::Array(a) => a.iter_mut().for_each(strip_ids),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }

    /// What follows a directive line reads as it does after any block, and as it does inside a container.
    #[test]
    fn soak_lines_after_a_directive_line_read_as_after_any_block() {
        let panel = ":::panel{kind=info}\nx\n:::\n";
        for b in AFTER_A_DIRECTIVE {
            let alone = nodes(b);
            let after = |head: &str| [nodes(head), alone.clone()].concat();
            assert_eq!(
                nodes(&format!("::toc\n{b}")),
                after("::toc\n"),
                "after a leaf line: {b:?}"
            );
            assert_eq!(
                nodes(&format!("{panel}{b}")),
                after(panel),
                "after a closing fence: {b:?}"
            );
            let inside = format!(":::panel{{kind=info}}\n{b}:::\n");
            let held = nodes(&inside)
                .first()
                .and_then(|p| p.get("content"))
                .cloned();
            assert_eq!(held, Some(Value::Array(alone)), "inside a panel: {b:?}");
            survives(b, &inside);
        }
        let soak = "[x](https://x.io/(a))<div>\n:::table\na<div>\n::::columns\n11. ::toc\n";
        assert!(
            survives("soak", soak)
                .to_json()
                .to_string()
                .contains("\"toc\""),
            "the toc stays a toc"
        );
    }

    /// `levels` panels, each in the `11.` item of the one above: every level costs the first parse one more round.
    fn nested_panels(levels: usize) -> String {
        let mut md = String::new();
        for i in 0..levels {
            let p = " ".repeat(4 * i);
            write!(md, "{p}:::panel{{kind=info}}\n{p}11. x\n\n").unwrap_or_default();
        }
        format!("{md}{}::toc\n", " ".repeat(4 * levels))
    }

    /// Eight rounds settle directive lines eight deep (7 panels and the toc); a toc nine deep needs a ninth round, so it
    /// reads as its text, the same on every read.
    #[test]
    fn nesting_past_the_first_parse_rounds_reads_as_text_and_stays_stable() {
        let count = |d: &Doc, kind: &str| {
            d.to_json()
                .to_string()
                .matches(&format!("\"type\":\"{kind}\""))
                .count()
        };
        let eight = survives("8 deep", &nested_panels(7));
        assert_eq!(
            (count(&eight, "panel"), count(&eight, "toc")),
            (7, 1),
            "eight deep settle"
        );
        let nine = nested_panels(8);
        let d = survives("9 deep", &nine);
        assert_eq!(
            (count(&d, "panel"), count(&d, "toc")),
            (8, 0),
            "the ninth line deep reads as text"
        );
        assert!(
            d.to_json().to_string().contains("\"text\":\"::toc\""),
            "kept as its source text"
        );
        let again = checked(&to_markdown(&d));
        assert_eq!(
            to_markdown(&again),
            to_markdown(&d),
            "a second read gives the same"
        );
    }

    /// Today's reading of a directive line inside a multi-line `<span`: pulldown-cmark takes no raw HTML there, so the
    /// line is a table of contents. Pinned so a parser upgrade that changes it is seen.
    #[test]
    fn a_directive_line_inside_a_multi_line_span_tag_reads_as_today() {
        let d = survives("span", "a <span\n::toc\n> b\n");
        let kinds: Vec<String> = d.blocks().iter().map(|b| b.kind.clone()).collect();
        assert_eq!(kinds, ["paragraph", "toc", "blockquote"]);
    }

    /// Directive lines inside code and raw HTML stay text, as before: the first parse still leaves them alone.
    #[test]
    fn directive_lines_inside_code_and_html_stay_text() {
        let cases = [
            "```\n::toc\n:::panel{kind=info}\n:::\n```\n",
            "a `b\n::toc\n:::\nc` d\n",
            "a `b\n:::panel{kind=info}\nc` d\n",
            "<div>\n::toc\n:::\n</div>\n",
            "x\n\n    ::toc\n    :::\n",
        ];
        for md in cases {
            let j = survives(md, md).to_json().to_string();
            assert!(
                !j.contains("\"toc\"")
                    && !j.contains("\"panel\"")
                    && j.contains("::toc") == md.contains("::toc"),
                "{md:?}: {j}"
            );
        }
    }

    // Soak of 50c246ea: bold that starts with a symbol after a non-space (U+200B) did not open on the second read.
    #[test]
    fn soak_bold_symbol_after_zero_width_space_is_stable() {
        survives(
            "zwsp bold",
            ":::panel{kind=warning}\n\u{200b}<strong>\u{1f680}",
        );
    }

    // ---- 2. stability: markdown → doc → markdown is a fixed point after one round ----

    const FRAGMENTS: &[&str] = &[
        ":::panel{kind=warning}\n",
        ":::\n",
        "::::columns\n",
        ":::column{width=50}\n",
        "::toc\n",
        "::tr\n",
        ":::table\n",
        ":::td{colspan=2}\n",
        ":::decisions\n",
        ":::expand{title=\"a b\"}\n",
        "::image{src=https://x.io/a.png width=99}\n",
        ":mention[Ana]{email=a@x.io}",
        ":date[2026-11-13]",
        ":status[ok]{tone=info}",
        ":rocket:",
        ":emoji[x]",
        ":page[t]{id=019a8f2e-7c1d-7a3b-9c2e-0123456789ab}",
        ":math{latex=\"a $ b\"}",
        ":entity[E]{kind=part id=P-1}",
        "<!-- b:abcdefgh -->\n",
        "<!-- b:abcdefgh b:ijklmnop align=center -->",
        "<!-- align=right -->\n",
        "<!-- x -->",
        "- ",
        "* ",
        "1. ",
        "3) ",
        "> ",
        "- [ ] ",
        "- [x] ",
        "  ",
        "    ",
        "\n",
        "\n\n",
        "**",
        "*",
        "_",
        "__",
        "~~",
        "~",
        "`",
        "``",
        "$",
        "$$\n",
        "```\n",
        "```mermaid\n",
        "```math\n",
        "~~~\n",
        "| a | b |\n| - | - |\n",
        "|",
        "---\n",
        "===\n",
        "[x](https://x.io/(a))",
        "![a](https://x.io/a.png \"cap\")",
        "<https://x.io>",
        "<u>",
        "</u>",
        "<mark data-color=\"blue\">",
        "</mark>",
        "<sub>",
        "</sup>",
        "<br>",
        "<strong>",
        "</em>",
        "&nbsp;",
        "&amp;",
        "&#32;",
        "\\",
        "\\\n",
        "# ",
        "###### ",
        "[",
        "]",
        "{",
        "}",
        "(",
        ")",
        "<!--",
        "-->",
        "<div>\n",
        "\t",
        "\u{a0}",
        "é",
        "🚀",
        "日本",
        "\u{200b}",
        "\u{0}",
        "\r\n",
    ];

    /// A block-directive line, then what cannot interrupt a paragraph, then a directive (the 1fae61ea soak's class).
    const TRAP_HEADS: &[&str] = &[
        ":::panel{kind=info}\n",
        ":::td\n",
        "::::columns\n",
        ":::expand{title=a}\n",
        ":::\n",
        "::toc\n",
    ];
    const TRAP_LONG: &[&str] = &["11. ", "10. x\n\n    ", "99) ", "123. a\n    "];
    const TRAP_OTHER: &[&str] = &[
        "2. x\n\n    ",
        "0. ",
        "7) x\n\n   ",
        "*\n  a\n\n    ",
        "-\n  a\n\n    ",
        "    ",
        "[a]: /u\n",
        "<x-y>\n",
    ];
    const TRAP_TAILS: &[&str] = &[
        "::toc\n",
        "::image{src=https://x.io/a.png}\n",
        ":::panel{kind=info}\n",
    ];

    fn trap() -> impl Strategy<Value = String> {
        let pick = |xs: &'static [&'static str]| prop::sample::select(xs).prop_map(String::from);
        let mid = prop_oneof![3 => pick(TRAP_LONG), 1 => pick(TRAP_OTHER)];
        (pick(TRAP_HEADS), mid, pick(TRAP_TAILS)).prop_map(|(h, m, t)| format!("\n{h}{m}{t}"))
    }

    fn soup() -> impl Strategy<Value = String> + Clone {
        let frag = prop_oneof![
            prop::sample::select(FRAGMENTS).prop_map(String::from),
            "[a-z0-9 ]{1,8}"
        ];
        prop::collection::vec(frag, 0..48).prop_map(|v| v.concat())
    }

    fn trapped() -> impl Strategy<Value = String> {
        (soup(), trap(), soup()).prop_map(|(a, t, b)| format!("{a}{t}{b}"))
    }

    /// Fragment soup; one case in twenty carries a trap.
    pub(crate) fn markdown_ish() -> impl Strategy<Value = String> {
        prop_oneof![19 => soup(), 1 => trapped()]
    }

    /// Replays a random red on every later run: its seed lands in `proptest-regressions/markdown_syntax.txt`.
    fn persisted() -> Option<Box<dyn FailurePersistence>> {
        let file = FileFailurePersistence::Direct("proptest-regressions/markdown_syntax.txt");
        Some(Box::new(file))
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: cases(256),
            failure_persistence: persisted(),
            ..ProptestConfig::default()
        })]

        #[test]
        fn markdown_output_is_stable(x in markdown_ish()) {
            let d = checked(&x);
            let md1 = to_markdown(&d);
            let md2 = to_markdown(&checked(&md1));
            prop_assert_eq!(&md1, &md2, "input {:?}", x);
            let ids1 = to_markdown_with(&d, &with_ids());
            prop_assert_eq!(to_markdown_with(&checked(&ids1), &with_ids()), ids1);
        }

        /// Every case carries a trap: the 1fae61ea class is met within the gate's cases.
        #[test]
        fn directive_traps_are_stable(x in trapped()) {
            let md1 = to_markdown(&checked(&x));
            prop_assert_eq!(&md1, &to_markdown(&checked(&md1)), "input {:?}", x);
        }
    }
}
