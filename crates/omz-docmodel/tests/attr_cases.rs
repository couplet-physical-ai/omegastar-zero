// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Closed attr values: the shared cases (the editor's `schema/attr-cases.json`, plus this crate's own rows) through `repair` and `validate`; hostile values never reach a `style` or `class`; the reviewer's probe.
#[cfg(test)]
#[path = "attr_cases/html.rs"]
mod html;
#[cfg(test)]
#[path = "attr_cases/probe.rs"]
mod probe;
#[cfg(test)]
#[path = "attr_cases/rows.rs"]
mod rows;

use omz_docmodel::{HtmlOpts, Node, doc_schema, repair, to_html};
use rows::{Row, check, item_rows, lookup_rows, unknown};
use serde_json::json;
use std::collections::BTreeSet;

#[cfg(test)]
mod tests {
    use super::*;

    /// The editor's shared cases (docs-editor 6c0a0da2, sha256 2cce8460…94a6): the authority for clamp vs reset.
    /// A row may carry `with`, the node's other attrs: it runs as `{...with, [attr]: value}`.
    const SHARED: &str = include_str!("../../../contract/docs/schema/attr-cases.json");

    fn run(rows: &[Row]) -> Vec<String> {
        let failed = rows.iter().filter_map(|r| check(r).err().map(|e| (r, e)));
        failed
            .map(|(r, e)| {
                format!(
                    "{:?}.{} = {}: {e} ({:?})",
                    r.node.as_ref().or(r.mark.as_ref()),
                    r.attr,
                    r.value,
                    r.note
                )
            })
            .collect()
    }

    fn shared_rows() -> Vec<Row> {
        let rows: Vec<Row> =
            serde_json::from_str(SHARED).unwrap_or_else(|e| panic!("attr-cases.json rows: {e}"));
        assert_eq!(
            rows.len(),
            324,
            "attr-cases.json changed: check the new rows here"
        );
        assert_eq!(
            rows.iter().filter(|r| r.with.is_some()).count(),
            23,
            "rows carrying the node's other attrs"
        );
        let odd: Vec<&Row> = rows.iter().filter(|r| !rows::rule_ok(r)).collect();
        assert!(
            odd.is_empty(),
            "rules are keep | clamp | default | lowercase (clean = value lowercased): {odd:?}"
        );
        rows
    }

    /// Every `owner.attr` of the schema (nodes and marks).
    fn all_attrs() -> BTreeSet<String> {
        let s = doc_schema();
        let nodes = s.nodes.iter().flat_map(|n| {
            n.attrs
                .iter()
                .map(move |a| format!("{}.{}", n.name, a.name))
        });
        let marks = s.marks.iter().flat_map(|m| {
            m.attrs
                .iter()
                .map(move |a| format!("{}.{}", m.name, a.name))
        });
        nodes
            .chain(marks)
            .filter(|k| !k.ends_with(".blockId"))
            .collect()
    }

    #[test]
    fn shared_cases_agree_with_repair_and_validate() {
        let rows = shared_rows();
        let foreign: Vec<String> = rows
            .iter()
            .filter(|r| unknown(r))
            .map(|r| format!("{:?}.{}", r.node, r.attr))
            .collect();
        assert!(
            foreign.is_empty(),
            "rows for attrs this schema does not have: {foreign:?}"
        );
        let covered: BTreeSet<String> = rows
            .iter()
            .map(|r| {
                format!(
                    "{}.{}",
                    r.node
                        .as_ref()
                        .or(r.mark.as_ref())
                        .cloned()
                        .unwrap_or_default(),
                    r.attr
                )
            })
            .collect();
        let missing: Vec<String> = all_attrs().difference(&covered).cloned().collect();
        eprintln!("attrs without a shared row: {missing:?}");
        let failures = run(&rows);
        assert!(
            failures.is_empty(),
            "{} of {} shared rows disagree:\n{}",
            failures.len(),
            rows.len(),
            failures.join("\n")
        );
    }

    #[test]
    fn local_cases_agree_with_repair_and_validate() {
        let mut rows: Vec<Row> =
            serde_json::from_str(rows::LOCAL).unwrap_or_else(|e| panic!("LOCAL: {e}"));
        rows.extend(lookup_rows());
        rows.extend(item_rows());
        assert!(
            rows.iter().all(|r| !unknown(r)),
            "a local row names an attr the schema lacks"
        );
        let failures = run(&rows);
        assert!(
            failures.is_empty(),
            "{} of {} local rows disagree:\n{}",
            failures.len(),
            rows.len(),
            failures.join("\n")
        );
    }

    /// Tags and attribute names only: what a value must never change.
    fn skeleton(html: &str) -> String {
        let attrs = regex::Regex::new(r#"="[^"]*""#).unwrap_or_else(|e| panic!("{e}"));
        let text = regex::Regex::new(r">[^<]*<").unwrap_or_else(|e| panic!("{e}"));
        text.replace_all(&attrs.replace_all(html, "=\"\""), "><")
            .into_owned()
    }

    fn render(lang: &str, emoji: &str, tone: &str) -> String {
        let status = json!({"type": "status", "attrs": {"text": "s", "tone": tone}});
        let doc = json!({"type": "doc", "content": [
            {"type": "codeBlock", "attrs": {"blockId": "cbkey00001", "language": lang}, "content": [{"type": "text", "text": "x"}]},
            {"type": "panel", "attrs": {"blockId": "pnkey00001", "emoji": emoji}, "content": [{"type": "paragraph", "attrs": {"blockId": "pakey00001"}}]},
            {"type": "paragraph", "attrs": {"blockId": "pbkey00001"}, "content": [status]},
        ]});
        to_html(
            &repair(serde_json::from_value::<Node>(doc).unwrap_or_default()),
            &HtmlOpts::default(),
        )
    }

    #[test]
    fn lookup_keys_render_as_plain_data() {
        let plain = render("rust", "x", "neutral");
        for key in ["__proto__", "constructor", "toString", "hasOwnProperty"] {
            let html = render(key, key, key);
            assert_eq!(
                skeleton(&html),
                skeleton(&plain),
                "{key} changed the structure:\n{html}"
            );
            assert!(
                html.contains(&format!("<code class=\"language-{key}\">")),
                "{key}: one class token\n{html}"
            );
            assert!(
                html.contains("data-tone=\"neutral\""),
                "{key} as a tone resets to neutral\n{html}"
            );
        }
    }
}
