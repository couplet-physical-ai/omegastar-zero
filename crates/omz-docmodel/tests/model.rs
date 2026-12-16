//! The editor's every-node fixture through validate, Yjs write/read, text, outline and refs; schema drift.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::items_after_statements,
    reason = "a helper type sits next to the test that uses it"
)]
use omz_docmodel::{
    Doc, FRAGMENT, SchemaErrorCode, doc_schema, ensure_block_ids, outline, read_y, refs, to_text,
    validate, write_y,
};
use serde_json::{Value, json};
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, Transact, Xml, XmlElementPrelim, XmlTextPrelim};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");

    fn fixture() -> Doc {
        let json: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

    fn roundtrip_y(doc: &Doc) -> Doc {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, doc);
        let txn = y.transact();
        read_y(&txn, &frag)
    }

    #[test]
    fn fixture_validates_and_is_a_fixed_point() {
        let doc = fixture();
        let again = validate(doc.to_json()).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(doc, again);
    }

    #[test]
    fn fixture_survives_yjs_exactly() {
        let doc = fixture();
        assert_eq!(roundtrip_y(&doc), doc);
    }

    #[test]
    fn fixture_covers_every_node_and_mark() {
        let mut nodes = BTreeSet::new();
        let mut marks = BTreeSet::new();
        fn walk(
            n: &omz_docmodel::Node,
            nodes: &mut BTreeSet<String>,
            marks: &mut BTreeSet<String>,
        ) {
            nodes.insert(n.kind.clone());
            marks.extend(n.marks.iter().map(|m| m.kind.clone()));
            n.content.iter().for_each(|c| walk(c, nodes, marks));
        }
        walk(fixture().root(), &mut nodes, &mut marks);
        let s = doc_schema();
        let all_nodes: BTreeSet<String> = s.node_names().map(String::from).collect();
        let all_marks: BTreeSet<String> = s.mark_names().map(String::from).collect();
        assert_eq!(nodes, all_nodes);
        assert_eq!(marks, all_marks);
    }

    #[test]
    fn schema_drift_is_caught() {
        let s = doc_schema();
        assert_eq!(omz_docmodel::schema_error(), None);
        assert_eq!(s.fragment, FRAGMENT);
        assert_eq!(
            omz_docmodel::schema_version(),
            1,
            "schema version changed: update the docmodel mirror tables and this test"
        );
        let names: Vec<&str> = s.node_names().collect();
        let expected = [
            "doc",
            "paragraph",
            "heading",
            "bulletList",
            "orderedList",
            "listItem",
            "taskList",
            "taskItem",
            "decisionList",
            "decisionItem",
            "blockquote",
            "codeBlock",
            "horizontalRule",
            "table",
            "tableRow",
            "tableHeader",
            "tableCell",
            "image",
            "file",
            "embed",
            "linkCard",
            "panel",
            "expand",
            "columns",
            "column",
            "toc",
            "childPages",
            "include",
            "mathBlock",
            "diagram",
            "text",
            "hardBreak",
            "pageLink",
            "entityLink",
            "mention",
            "date",
            "status",
            "emoji",
            "math",
        ];
        assert_eq!(
            names, expected,
            "schema.json nodes changed: the Rust tables (text, markdown, html, confluence) must follow"
        );
        let marks: Vec<&str> = s.mark_names().collect();
        let expected_marks = [
            "link",
            "bold",
            "italic",
            "underline",
            "strike",
            "code",
            "textColor",
            "highlight",
            "subscript",
            "superscript",
        ];
        assert_eq!(marks, expected_marks);
    }

    #[test]
    fn validate_refuses_and_sanitizes() {
        let bad = |v: Value| validate(v).err().map(|e| e.code);
        assert_eq!(
            bad(json!({"type":"doc","content":[{"type":"blink"}]})),
            Some(SchemaErrorCode::UnknownNode)
        );
        assert_eq!(
            bad(json!({"type":"doc","content":[{"type":"paragraph","attrs":{"onclick":"x"}}]})),
            Some(SchemaErrorCode::UnknownAttr)
        );
        assert_eq!(
            bad(json!({"type":"doc","content":[{"type":"heading","attrs":{"level":7}}]})),
            Some(SchemaErrorCode::BadAttr)
        );
        assert_eq!(
            bad(json!({"type":"doc","content":[]})),
            Some(SchemaErrorCode::BadContent)
        );
        assert_eq!(
            bad(json!({"type":"doc","content":[{"type":"text","text":"loose"}]})),
            Some(SchemaErrorCode::BadContent)
        );
        assert_eq!(
            bad(
                json!({"type":"doc","content":[{"type":"embed","attrs":{"url":"https://evil.example/x","provider":"youtube"}}]})
            ),
            Some(SchemaErrorCode::MissingAttr)
        );
        let linked = json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":"javascript:alert(1)"}}]}]}]});
        let doc = validate(linked).unwrap_or_else(|e| panic!("{e}"));
        assert!(
            doc.blocks()[0].content[0].marks.is_empty(),
            "unsafe link dropped, text kept"
        );
        let mut deep = json!({"type":"paragraph"});
        for _ in 0..60 {
            deep = json!({"type":"blockquote","content":[deep]});
        }
        assert_eq!(
            bad(json!({"type":"doc","content":[deep]})),
            Some(SchemaErrorCode::TooDeep)
        );
    }

    #[test]
    fn validate_fills_and_dedupes_block_ids() {
        let doc = validate(json!({"type":"doc","content":[
        {"type":"paragraph","attrs":{"blockId":"same-id-1"}},
        {"type":"paragraph","attrs":{"blockId":"same-id-1"}},
        {"type":"paragraph"}]}))
        .unwrap_or_else(|e| panic!("{e}"));
        let ids: Vec<&str> = doc.blocks().iter().filter_map(|b| b.block_id()).collect();
        assert_eq!(ids.len(), 3);
        assert_eq!(ids[0], "same-id-1");
        assert_ne!(ids[1], "same-id-1");
        assert_ne!(ids[1], ids[2]);
    }

    #[test]
    fn text_outline_refs() {
        let doc = fixture();
        let text = to_text(&doc);
        assert!(text.starts_with("Every node\n"), "{text}");
        let o = outline(&doc);
        assert_eq!(o[0].text, "Every node");
        assert_eq!(o[0].id.as_deref(), Some("h1aaaaaaaa"));
        let r = refs(&doc);
        assert!(
            r.page_ids
                .iter()
                .any(|p| p == "019a8f2e-7c1d-7a3b-9c2e-0123456789ab")
        );
        assert!(r.links.iter().any(|l| l == "https://example.com/x?y=1"));
        assert_ne!(r.mentions, [] as [String; 0]);
    }

    #[test]
    fn write_y_keeps_unchanged_blocks_in_place() {
        let doc = fixture();
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &frag, &doc);
        let ids_before: Vec<_> = {
            let txn = y.transact();
            (0..frag.len(&txn))
                .filter_map(|i| frag.get(&txn, i))
                .map(|n| format!("{:?}", n.as_ref().id()))
                .collect()
        };
        let mut json = doc.to_json();
        json["content"][1]["content"][0]["text"] = json!("changed ");
        let changed = validate(json).unwrap_or_else(|e| panic!("{e}"));
        write_y(&mut y.transact_mut(), &frag, &changed);
        let txn = y.transact();
        let ids_after: Vec<_> = (0..frag.len(&txn))
            .filter_map(|i| frag.get(&txn, i))
            .map(|n| format!("{:?}", n.as_ref().id()))
            .collect();
        assert_eq!(ids_before.len(), ids_after.len());
        let same = ids_before
            .iter()
            .zip(&ids_after)
            .filter(|(a, b)| a == b)
            .count();
        assert_eq!(
            same,
            ids_before.len(),
            "the edited block is updated in place; every top-level item is kept"
        );
        assert_eq!(read_y(&txn, &frag), changed);
    }

    #[test]
    fn read_y_survives_foreign_content_and_derives_stable_ids() {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.insert_attribute(&mut txn, "indent", "not-a-number");
            p.push_back(&mut txn, XmlTextPrelim::new("hello"));
            let alien = frag.push_back(&mut txn, XmlElementPrelim::empty("futureWidget"));
            alien.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            frag.push_back(&mut txn, XmlTextPrelim::new("stray text"));
        }
        let first = read_y(&y.transact(), &frag);
        let second = read_y(&y.transact(), &frag);
        assert_eq!(first, second, "ids derived from Yjs items are stable");
        assert_eq!(first.blocks()[0].attrs["indent"], json!(0));
        assert!(validate(first.to_json()).is_ok());
        let n = ensure_block_ids(&mut y.transact_mut(), &frag);
        assert!(n >= 2);
        assert_eq!(
            read_y(&y.transact(), &frag).blocks()[0].block_id(),
            first.blocks()[0].block_id()
        );
    }

    #[test]
    fn repaired_docs_always_validate() {
        let raw = json!({"type": "doc", "content": [
        {"type": "paragraph", "content": [
            {"type": "text", "text": "hi "},
            {"type": "mention", "attrs": {"label": "Ana"}},
            {"type": "pageLink", "attrs": {}}]},
        {"type": "linkCard", "attrs": {"url": "javascript:alert(1)"}},
        {"type": "file", "attrs": {"name": "x.pdf"}},
        {"type": "embed", "attrs": {"url": "https://evil.example/x"}}]});
        let node: omz_docmodel::Node =
            serde_json::from_value(raw).unwrap_or_else(|e| panic!("{e}"));
        let doc = omz_docmodel::repair(node);
        assert!(
            validate(doc.to_json()).is_ok(),
            "{:?}",
            validate(doc.to_json())
        );
        assert_eq!(to_text(&doc), "hi @Ana\nhttps://evil.example/x");
    }
}
