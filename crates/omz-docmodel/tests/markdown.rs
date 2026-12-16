// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The markdown dialect: the every-node fixture, the documented lossy cases and the docs-survive property
//! (syntax, snapshots and hostile input are in `markdown_syntax.rs`).
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
#![expect(
    clippy::unnecessary_wraps,
    reason = "generators share one signature for the strategy table"
)]
use omz_docmodel::{
    Doc, MarkdownOpts, Node, from_markdown, repair, to_markdown, to_markdown_with, validate,
};
use proptest::prelude::*;
use serde_json::{Value, json};

#[cfg(test)]
fn doc(json: Value) -> Doc {
    validate(json).unwrap_or_else(|e| panic!("test doc must validate: {e}"))
}

#[cfg(test)]
mod docgen;
#[cfg(test)]
mod soak;

macro_rules! seeds {
    ($($name:ident = $seed:literal),* $(,)?) => {$(
        #[test]
        fn $name() {
            let seed: u64 = $seed;
            let lost = loss(&docgen::doc(seed));
            assert!(lost.is_none(), "seed {seed}: {}", lost.unwrap_or_default());
        }
    )*};
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::test_runner::FailurePersistence;
    use proptest::test_runner::FileFailurePersistence;
    use std::mem;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");
    const DELIMITED: [&str; 3] = ["bold", "italic", "strike"];

    fn fixture() -> Doc {
        let json: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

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

    // ---- the documented lossy cases, applied to an expected document ----

    /// Edge whitespace of bold/italic/strike runs moves out of the run (same rule as the writer).
    fn hoist(nodes: Vec<Node>, kind: &str, leading: bool) -> Vec<Node> {
        let mut nodes = nodes;
        if !leading {
            nodes.reverse();
        }
        let has = |n: &Node| n.marks.iter().any(|m| m.kind == kind);
        let (mut out, mut in_run) = (Vec::new(), false);
        for mut n in nodes {
            if has(&n) && !in_run && n.is_text() {
                out.extend(peel(&mut n, kind, leading));
            }
            let keep = n.text.as_deref() != Some("");
            in_run = has(&n) && keep;
            out.extend(keep.then_some(n));
        }
        if !leading {
            out.reverse();
        }
        out
    }

    fn peel(n: &mut Node, kind: &str, leading: bool) -> Option<Node> {
        let t = n.text.take().unwrap_or_default();
        let core = if leading {
            t.trim_start()
        } else {
            t.trim_end()
        }
        .to_string();
        let ws = if leading {
            &t[..t.len() - core.len()]
        } else {
            &t[core.len()..]
        };
        let cut = (!ws.is_empty()).then(|| {
            Node::text(
                ws,
                n.marks.iter().filter(|m| m.kind != kind).cloned().collect(),
            )
        });
        n.text = Some(core);
        cut
    }

    fn lone_break(n: &Node) -> bool {
        matches!(n.kind.as_str(), "paragraph" | "decisionItem")
            && matches!(n.content.as_slice(), [b] if b.kind == "hardBreak")
    }

    /// A lone hard break cannot be written outside headings and pipe-table cells: the block reads back empty.
    fn hoist_tree(n: &mut Node, in_pipe_table: bool) {
        if !in_pipe_table && lone_break(n) {
            n.content.clear();
        }
        if n.content.iter().any(Node::is_text) {
            for kind in DELIMITED.iter().chain(&DELIMITED) {
                n.content = hoist(hoist(mem::take(&mut n.content), kind, true), kind, false);
            }
        }
        let pipe = in_pipe_table || (n.kind == "table" && simple_table(n));
        n.content.iter_mut().for_each(|c| hoist_tree(c, pipe));
    }

    fn plain_cell(c: &Node, head: bool) -> bool {
        let p = c.content.first();
        let defaults = [
            ("colspan", json!(1)),
            ("rowspan", json!(1)),
            ("colwidth", Value::Null),
            ("background", Value::Null),
        ];
        c.kind == if head { "tableHeader" } else { "tableCell" }
            && c.content.len() == 1
            && p.is_some_and(|p| p.kind == "paragraph" && p.attrs.get("indent") == Some(&json!(0)))
            && defaults.iter().all(|(k, v)| c.attrs.get(*k) == Some(v))
    }

    fn align(r: &Node, col: usize) -> Option<&str> {
        r.content
            .get(col)
            .and_then(|c| c.content.first())
            .and_then(|p| p.attr_str("textAlign"))
    }

    /// The writer's pipe-table rule (cell paragraph ids are not written for these).
    fn simple_table(t: &Node) -> bool {
        let width = t.content.first().map_or(0, |r| r.content.len());
        let rows_ok = t.content.iter().enumerate().all(|(i, r)| {
            r.content.len() == width && r.content.iter().all(|c| plain_cell(c, i == 0))
        });
        let head = |col| t.content.first().and_then(|h| align(h, col));
        let aligned = (0..width).all(|col| t.content.iter().all(|r| align(r, col) == head(col)));
        let justify = t
            .content
            .iter()
            .any(|r| (0..width).any(|col| align(r, col) == Some("justify")));
        width > 0 && rows_ok && aligned && !justify
    }

    fn forget_cell_ids(n: &mut Node) {
        if n.kind == "table" && simple_table(n) {
            for p in n
                .content
                .iter_mut()
                .flat_map(|r| r.content.iter_mut())
                .flat_map(|c| c.content.iter_mut())
            {
                p.attrs.insert("blockId".into(), Value::Null);
            }
        }
        n.content.iter_mut().for_each(forget_cell_ids);
    }

    /// A mention's address is never written: it reads back null (id and label survive).
    fn forget_emails(n: &mut Node) {
        if n.kind == "mention" {
            n.attrs.insert("email".into(), Value::Null);
        }
        n.content.iter_mut().for_each(forget_emails);
    }

    fn expected(d: &Doc) -> Node {
        let mut n = d.root().clone();
        hoist_tree(&mut n, false);
        forget_emails(&mut n);
        let mut n = repair(n).into_node();
        forget_cell_ids(&mut n);
        n
    }

    fn round_trip(d: &Doc) -> (String, Node) {
        let md = to_markdown_with(d, &with_ids());
        let mut back = checked(&md).into_node();
        forget_cell_ids(&mut back);
        (md, back)
    }

    /// Inline math with an escaped brace and no partner (`\{}`, `\left\{ x \right.` in a Confluence cases block) read back
    /// as text when written `$…$`; it is written `:math{latex=…}` instead (`markdown_inert` proptest find, 2026-11-15).
    #[test]
    fn inline_math_with_a_lone_escaped_brace_survives_markdown() {
        for latex in [
            "\\{}",
            "\\left\\{ x \\right.",
            "a\\{b",
            "\\}{",
            "\\{x\\}",
            "\\\\{}",
            "f(x) = \\{1\\}",
        ] {
            let d = doc(
                json!({"type": "doc", "content": [{"type": "paragraph", "content": [
            {"type": "text", "text": "see "}, {"type": "math", "attrs": {"latex": latex}},
            {"type": "text", "text": "x"}]}]}),
            );
            let (md, back) = round_trip(&d);
            assert_eq!(back, expected(&d), "{latex}: {md}");
            assert_eq!(
                to_markdown_with(&from_markdown(&md), &with_ids()),
                md,
                "{latex}: a fixed point"
            );
        }
    }

    // ---- 1. the every-node fixture ----

    #[test]
    fn every_node_survives_json_markdown_json() {
        let f = fixture();
        let (md, back) = round_trip(&f);
        assert_eq!(back, expected(&f), "markdown was:\n{md}");
        let p1 = back.content.get(1).unwrap_or_else(|| panic!("p1"));
        let runs: Vec<(&str, Vec<&str>)> = p1
            .content
            .iter()
            .take(6)
            .map(|n| {
                (
                    n.text.as_deref().unwrap_or(""),
                    n.marks.iter().map(|m| m.kind.as_str()).collect(),
                )
            })
            .collect();
        let hoisted = vec![
            ("bold", vec!["bold"]),
            (" ", vec![]),
            ("italic underline", vec!["italic", "underline"]),
            (" ", vec!["underline"]),
            ("strike", vec!["strike"]),
            (" ", vec![]),
        ];
        assert_eq!(
            runs, hoisted,
            "the only loss: edge spaces leave bold/italic/strike"
        );
        assert_eq!(
            to_markdown_with(&from_markdown(&md), &with_ids()),
            md,
            "ids-on output is a fixed point"
        );
    }

    #[test]
    fn every_node_without_ids_keeps_everything_but_ids() {
        let f = fixture();
        let back = checked(&to_markdown(&f));
        let strip = |d: &Node| {
            let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
            strip_ids(&mut v);
            v
        };
        assert_eq!(strip(back.root()), strip(&expected(&f)));
    }

    fn strip_ids(v: &mut Value) {
        match v {
            Value::Object(m) => {
                m.remove("blockId");
                m.values_mut().for_each(strip_ids);
            }
            Value::Array(a) => a.iter_mut().for_each(strip_ids),
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
        }
    }

    #[test]
    fn lossy_code_languages_are_exactly_these() {
        let d = doc(json!({"type": "doc", "content": [
            {"type": "codeBlock", "attrs": {"language": "mermaid"}, "content": [{"type": "text", "text": "graph TD"}]},
            {"type": "codeBlock", "attrs": {"language": "math"}, "content": [{"type": "text", "text": "x^2"}]},
            {"type": "paragraph", "content": [{"type": "text", "text": "a\nb"}]}
        ]}));
        let back = checked(&to_markdown(&d));
        let kinds: Vec<&str> = back.blocks().iter().map(|b| b.kind.as_str()).collect();
        assert_eq!(kinds, ["diagram", "mathBlock", "paragraph"]);
        let inline: Vec<&str> = back.blocks()[2]
            .content
            .iter()
            .map(|n| n.kind.as_str())
            .collect();
        assert_eq!(inline, ["text", "hardBreak", "text"]);
    }

    #[test]
    fn lossy_inline_cases_are_exactly_these() {
        let bold = json!([{"type": "bold"}]);
        let d = doc(json!({"type": "doc", "content": [
            {"type": "paragraph", "content": [
                {"type": "text", "text": "a"}, {"type": "hardBreak", "marks": bold}, {"type": "text", "text": "b"},
                {"type": "date", "attrs": {"date": "2026-11-13"}, "marks": [{"type": "code"}]},
                {"type": "mention", "attrs": {"email": "a@x.io", "label": ""}}]},
            {"type": "paragraph", "content": [{"type": "hardBreak"}]},
            {"type": "table", "content": [{"type": "tableRow", "content": [{"type": "tableHeader", "content": [
                {"type": "paragraph", "attrs": {"blockId": "cellpara1"}, "content": [{"type": "text", "text": "h"}]}]}]}]}
        ]}));
        let back = checked(&to_markdown_with(&d, &with_ids()));
        let p = &back.blocks()[0].content;
        assert!(
            p[1].kind == "hardBreak" && p[1].marks.is_empty(),
            "hardBreak marks dropped"
        );
        assert_eq!(p[2].text.as_deref(), Some("b"), "text after a marked break");
        assert!(
            p[3].kind == "date" && p[3].marks.is_empty(),
            "code mark on an atom dropped"
        );
        assert_eq!(
            p[4].attrs.get("label"),
            Some(&Value::Null),
            "empty label reads back null"
        );
        assert_eq!(
            p[4].attrs.get("email"),
            Some(&Value::Null),
            "a mention's address is never written"
        );
        assert!(
            back.blocks()[1].content.is_empty(),
            "a lone hard break reads back as an empty paragraph"
        );
        let cell = &back.blocks()[2].content[0].content[0].content[0];
        assert_ne!(
            cell.block_id(),
            Some("cellpara1"),
            "pipe-table cell paragraphs get fresh ids"
        );
    }

    /// The first place two JSON trees differ, for readable property failures.
    fn first_diff(a: &Value, b: &Value, path: &str) -> String {
        match (a, b) {
            (Value::Object(x), Value::Object(y)) if x.len() == y.len() => x
                .iter()
                .map(|(k, v)| {
                    first_diff(v, y.get(k).unwrap_or(&Value::Null), &format!("{path}/{k}"))
                })
                .find(|d| !d.is_empty())
                .unwrap_or_default(),
            (Value::Array(x), Value::Array(y)) if x.len() == y.len() => x
                .iter()
                .zip(y)
                .enumerate()
                .map(|(i, (v, w))| first_diff(v, w, &format!("{path}/{i}")))
                .find(|d| !d.is_empty())
                .unwrap_or_default(),
            _ if a == b => String::new(),
            _ => format!("{path}:\n want {a}\n got  {b}"),
        }
    }
    #[test]
    fn math_with_unbalanced_braces_round_trips() {
        for tex in ["a{", "}b{", "\\{x", "x^{2}", "a\\}"] {
            let math = json!([{"type": "mathBlock", "attrs": {"blockId": "mmmmmm0001"}, "content": [{"type": "text", "text": tex}]}]);
            let d = validate(json!({"type": "doc", "content": [{"type": "panel", "attrs": {"blockId": "pppppp0001", "kind": "info"}, "content": math}]}))
            .unwrap_or_else(|e| panic!("{e}"));
            let md = to_markdown_with(&d, &with_ids());
            assert_eq!(from_markdown(&md), d, "{tex}: {md}");
        }
    }

    /// Replays a random red on every later run: its seed lands in `proptest-regressions/markdown.txt`.
    fn persisted() -> Option<Box<dyn FailurePersistence>> {
        let file = FileFailurePersistence::Direct("proptest-regressions/markdown.txt");
        Some(Box::new(file))
    }

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: 256,
            failure_persistence: persisted(),
            ..ProptestConfig::default()
        })]

        #[test]
        fn docs_survive_markdown(seed in any::<u64>()) {
            let d = docgen::doc(seed);
            let (md, back) = round_trip(&d);
            let want = serde_json::to_value(expected(&d)).unwrap_or_default();
            let got = serde_json::to_value(&back).unwrap_or_default();
            prop_assert!(got == want, "seed {}\nmarkdown:\n{}\n{}", seed, md, first_diff(&want, &got, ""));
        }
    }

    /// `d` round-tripped with ids against `expected`: `None` when equal, else where they first differ and the markdown.
    fn loss(d: &Doc) -> Option<String> {
        let (md, back) = round_trip(d);
        let want = serde_json::to_value(expected(d)).unwrap_or_default();
        let got = serde_json::to_value(&back).unwrap_or_default();
        (got != want).then(|| format!("{}\nmarkdown:\n{md}", first_diff(&want, &got, "")))
    }

    /// `loss` of a JSON document (`None` when it is not a valid document).
    fn json_loss(v: &Value) -> Option<String> {
        validate(v.clone()).ok().and_then(|d| loss(&d))
    }

    // Seeds that failed docs_survive_markdown (8003… in docs-server's gate at 803f550, the rest in soaks of 9610649):
    // all are `code_span_padding_counts_only_spaces` except 15914673845578262971 (`code_after_item_comment_is_code`).
    seeds! {
        seed_8003295608931896178_survives_markdown = 8_003_295_608_931_896_178,
        seed_16878216980396021546_survives_markdown = 16_878_216_980_396_021_546,
        seed_15611877698579703040_survives_markdown = 15_611_877_698_579_703_040,
        seed_1874931203269898246_survives_markdown = 1_874_931_203_269_898_246,
        seed_15914673845578262971_survives_markdown = 15_914_673_845_578_262_971,
        seed_3968796440202774968_survives_markdown = 3_968_796_440_202_774_968,
        seed_12881342338233726834_survives_markdown = 12_881_342_338_233_726_834,
    }

    /// A code span with space edges around a tab or no-break space: the reader strips one edge space unless the span
    /// is all U+0020, so the writer must pad it (it used `trim()`, which also counts tab and NBSP as space).
    #[test]
    fn code_span_padding_counts_only_spaces() {
        code_spans_survive(&[
            " \u{a0} ",
            "  \u{a0}  ",
            " \t ",
            " \t\u{a0}\u{2003} ",
            " a ",
            "\u{a0}",
            "\t",
        ]);
    }

    /// Each span alone in a paragraph, a list item and a pipe-table cell.
    fn code_spans_survive(texts: &[&str]) {
        for text in texts {
            let p = json!({"type": "paragraph", "content": [{"type": "text", "text": text, "marks": [{"type": "code"}]}]});
            let item =
                json!({"type": "bulletList", "content": [{"type": "listItem", "content": [p]}]});
            let row =
                json!({"type": "tableRow", "content": [{"type": "tableHeader", "content": [p]}]});
            let d = doc(
                json!({"type": "doc", "content": [p, item, {"type": "table", "content": [row]}]}),
            );
            let lost = loss(&d);
            assert!(lost.is_none(), "{text:?}: {}", lost.unwrap_or_default());
        }
    }

    /// All-U+0020 spans are written unpadded and the reader keeps every space (nothing is stripped).
    #[test]
    fn code_span_of_only_spaces_survives() {
        code_spans_survive(&[" ", "  ", "   ", "     "]);
    }

    /// A backtick at an edge is padded and fenced longer than its run, whitespace edges or not.
    #[test]
    fn code_span_with_edge_backticks_survives() {
        code_spans_survive(&["` x", "x `", " `", "` ", "``  ``", "`", " `` ", "`\u{a0}`"]);
    }

    /// After a list item's id comment (an HTML block to the rewriter's first parse) code spans were unknown, so a
    /// directive was read from `:date[]{` in the code through the `}` of the mention after it.
    #[test]
    fn code_after_item_comment_is_code() {
        let inline = json!([
            {"type": "text", "text": ":date[]{", "marks": [{"type": "code"}]},
            {"type": "mention", "attrs": {"id": "019a8f2e-7c1d-7a3b-9c2e-0123456789ac"}}
        ]);
        for list in ["bulletList", "orderedList"] {
            let item =
                json!({"type": "listItem", "content": [{"type": "paragraph", "content": inline}]});
            let d = doc(json!({"type": "doc", "content": [{"type": list, "content": [item]}]}));
            let lost = loss(&d);
            assert!(lost.is_none(), "{list}: {}", lost.unwrap_or_default());
        }
    }

    /// Soak: `DM_SOAK_CASES=200000 DM_SOAK_SECS=900 DM_SOAK_START=7000001 cargo test -p omz-docmodel --test markdown
    /// -- --ignored --exact soak_docs_survive_markdown --nocapture`; then `DM_SEEDS=<seed,…> … shrink_seeds` minimizes.
    #[test]
    #[ignore = "the 200k soak, run by soak-sha.sh"]
    fn soak_docs_survive_markdown() {
        soak::run(&|seed| loss(&docgen::doc(seed)));
    }

    #[test]
    #[ignore = "minimizes failing soak seeds (DM_SEEDS=…); a tool"]
    fn shrink_seeds() {
        soak::shrink_seeds(&|seed| docgen::doc(seed).to_json(), &json_loss);
    }
}
