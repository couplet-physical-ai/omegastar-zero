// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Table widths exactly as the editor paints them (`tableDom.ts` at docs-editor 8d85e635): a `colwidth` of 0 is a
//! column without a width in every writer, and the painted table width is capped at 50,000 px.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, Node, from_markdown, render_html, repair, to_html, to_markdown,
    validate, write_y,
};
use regex::Regex;
use serde_json::{Value, json};
use yrs::{Doc as YDoc, Transact};

#[cfg(test)]
fn doc(tables: Vec<Value>) -> Doc {
    validate(json!({"type": "doc", "content": tables})).unwrap_or_else(|e| panic!("{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cell(kind: &str, colspan: usize, colwidth: Value) -> Value {
        let p = json!({"type": "paragraph", "content": [{"type": "text", "text": "x"}]});
        json!({"type": kind, "attrs": {"colspan": colspan, "colwidth": colwidth}, "content": [p]})
    }

    fn table(id: &str, rows: Vec<Vec<Value>>) -> Value {
        let rows: Vec<Value> = rows
            .into_iter()
            .map(|r| json!({"type": "tableRow", "content": r}))
            .collect();
        json!({"type": "table", "attrs": {"blockId": id}, "content": rows})
    }

    /// The page through `render_html` of a Yjs doc written from `d`.
    fn from_yjs(d: &Doc, opts: &HtmlOpts) -> String {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            write_y(&mut txn, &frag, d);
        }
        render_html(&y.transact(), &frag, opts)
    }

    /// `(table style, col styles)` of each table in `html`.
    fn frames(html: &str) -> Vec<(String, Vec<String>)> {
        let tables = Regex::new(r#"<table style="([^"]*)"><colgroup>(.*?)</colgroup>"#)
            .unwrap_or_else(|e| panic!("{e}"));
        let cols = Regex::new(r#"<col style="([^"]*)">"#).unwrap_or_else(|e| panic!("{e}"));
        let frame = |c: regex::Captures<'_>| {
            (
                c[1].to_string(),
                cols.captures_iter(&c[2])
                    .map(|k| k[1].to_string())
                    .collect(),
            )
        };
        tables.captures_iter(html).map(frame).collect()
    }

    const HIDING: &[&str] = &[
        "width:0",
        "min-width:0",
        "display:none",
        "visibility",
        "hidden",
        "collapse",
    ];

    #[test]
    fn colwidth_zero_means_no_width_in_every_writer() {
        let some = table(
            "tzero00001",
            vec![
                vec![cell("tableHeader", 2, json!([0, 120]))],
                vec![
                    cell("tableCell", 1, json!([0])),
                    cell("tableCell", 1, json!([120])),
                ],
            ],
        );
        let none = table(
            "tzero00002",
            vec![vec![cell("tableCell", 3, json!([0, 0, 0]))]],
        );
        let d = doc(vec![some, none]);
        let plain = HtmlOpts::default();
        let page = to_html(
            &d,
            &HtmlOpts {
                standalone: true,
                ..HtmlOpts::default()
            },
        );
        let (sheet, body) = page
            .split_once("</style>")
            .unwrap_or_else(|| panic!("no stylesheet:\n{page}"));
        let outputs = [to_html(&d, &plain), from_yjs(&d, &plain), body.to_string()];
        let expected = vec![
            (
                "min-width:168px".to_string(),
                vec!["min-width:48px".to_string(), "width:120px".to_string()],
            ),
            (
                "min-width:144px".to_string(),
                vec!["min-width:48px".to_string(); 3],
            ),
        ];
        for html in &outputs {
            let hit = HIDING.iter().find(|h| html.contains(**h));
            assert!(hit.is_none(), "{hit:?} in\n{html}");
            assert_eq!(frames(html), expected, "{html}");
        }
        assert_eq!(
            outputs[0], outputs[1],
            "render_html of the Yjs doc is to_html of the doc"
        );
        for rule in [
            "col{",
            "colgroup{",
            "visibility:",
            "col[",
            "td{display",
            "th{display",
        ] {
            assert!(
                !sheet.contains(rule),
                "the export sheet hides or sizes columns with `{rule}`"
            );
        }
        let md = to_markdown(&d);
        assert!(!md.contains("width:") && !md.contains("px"), "{md}");
        let back = from_markdown(&md);
        let header = |d: &Doc| {
            d.blocks()
                .first()
                .map(|t| t.content[0].content[0].attrs["colwidth"].clone())
        };
        assert_eq!(
            header(&back),
            Some(json!([0, 120])),
            "markdown keeps 0 as no width, never a width:\n{md}"
        );
    }

    /// Every column's painted width in px (a `min-width` column paints its minimum).
    fn painted(cols: &[String]) -> Vec<u64> {
        let px = |s: &str| {
            s.rsplit(':')
                .next()
                .and_then(|v| v.strip_suffix("px"))
                .and_then(|v| v.parse().ok())
        };
        cols.iter()
            .map(|c| px(c).unwrap_or_else(|| panic!("{c}")))
            .collect()
    }

    fn capped(d: &Doc) -> (String, Vec<u64>) {
        let html = to_html(d, &HtmlOpts::default());
        let mut all = frames(&html);
        assert_eq!(all.len(), 1, "{html}");
        let (style, cols) = all.remove(0);
        (style, painted(&cols))
    }

    #[test]
    fn table_width_is_capped_like_the_client() {
        let merged = table(
            "tcap000001",
            vec![vec![cell("tableCell", 1000, json!(vec![10_000; 1000]))]],
        );
        let cells = table(
            "tcap000002",
            vec![
                (0..1000)
                    .map(|_| cell("tableCell", 1, json!([10_000])))
                    .collect(),
            ],
        );
        for t in [merged, cells] {
            let d = repair(
                serde_json::from_value::<Node>(json!({"type": "doc", "content": [t]}))
                    .unwrap_or_default(),
            );
            let (style, cols) = capped(&d);
            let total: u64 = cols.iter().sum();
            assert_eq!(cols.len(), 1000);
            assert!(
                total <= 50_000 && cols.iter().all(|w| *w >= 48),
                "total {total}"
            );
            assert_eq!(
                (style, cols[0]),
                ("width:50000px".to_string(), 50),
                "floor(10000 * 50000 / 1e7)"
            );
        }
        let six = doc(vec![table(
            "tcap000003",
            vec![vec![cell("tableCell", 6, json!(vec![10_000; 6]))]],
        )]);
        assert_eq!(
            capped(&six),
            ("width:49998px".to_string(), vec![8333; 6]),
            "floor(10000 * 50000 / 60000)"
        );
        let mixed = vec![
            cell("tableCell", 3, json!([10_000, 0, 10_000])),
            cell("tableCell", 4, json!(vec![10_000; 4])),
        ];
        let mixed = doc(vec![table("tcap000004", vec![mixed])]);
        let (style, cols) = capped(&mixed);
        let big = 10_000 * 50_000 / (6 * 10_000 + 48);
        assert_eq!(
            (style, cols),
            (
                format!("min-width:{}px", 6 * big + 48),
                vec![big, 48, big, big, big, big, big]
            )
        );
    }
}
