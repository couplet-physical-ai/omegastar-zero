//! Block ops, minimal Yjs writes and the history diff.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use omz_docmodel::{
    BlockOp, ChangeKind, Doc, FRAGMENT, OpError, apply_ops, diff, read_y, validate, write_y,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, ReadTxn, Transact, Xml, XmlElementPrelim, XmlFragmentRef, XmlTextPrelim};

#[cfg(test)]
fn page(blocks: Value) -> (YDoc, XmlFragmentRef) {
    let doc = validate(json!({"type": "doc", "content": blocks})).unwrap_or_else(|e| panic!("{e}"));
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &frag, &doc);
    (y, frag)
}

#[cfg(test)]
fn para(id: &str, text: &str) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": text}]})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops(v: Value) -> Vec<BlockOp> {
        serde_json::from_value(v).unwrap_or_else(|e| panic!("ops: {e}"))
    }

    fn run(y: &YDoc, frag: &XmlFragmentRef, v: Value) -> Result<omz_docmodel::Applied, OpError> {
        apply_ops(&mut y.transact_mut(), frag, &ops(v))
    }

    fn read(y: &YDoc, frag: &XmlFragmentRef) -> Doc {
        read_y(&y.transact(), frag)
    }

    fn texts(d: &Doc) -> Vec<String> {
        d.blocks()
            .iter()
            .map(omz_docmodel::Node::plain_text)
            .collect()
    }

    fn item_ids(y: &YDoc, frag: &XmlFragmentRef) -> Vec<String> {
        let txn = y.transact();
        (0..frag.len(&txn))
            .filter_map(|i| frag.get(&txn, i))
            .map(|n| format!("{:?}", n.as_ref().id()))
            .collect()
    }

    #[test]
    fn wire_shape_is_tagged_snake_case() {
        let o = ops(
            json!([{"op": "insert_after", "block_id": "abcdef1", "markdown": "hi"}, {"op": "delete", "block_id": "abcdef1"}]),
        );
        assert!(
            matches!(&o[0], BlockOp::InsertAfter { block_id, markdown: Some(_), blocks: None } if block_id == "abcdef1")
        );
        assert_eq!(
            serde_json::to_value(&o[1]).unwrap_or_default(),
            json!({"op": "delete", "block_id": "abcdef1"})
        );
        assert!(
            serde_json::from_value::<BlockOp>(json!({"op": "delete", "block_id": "x", "oops": 1}))
                .is_err()
        );
    }

    #[test]
    fn insert_append_replace_delete() {
        let (y, frag) = page(json!([para("aaaaaa1", "one"), para("bbbbbb2", "two")]));
        let a = run(
        &y,
        &frag,
        json!([
            {"op": "insert_after", "block_id": "aaaaaa1", "blocks": [para("cccccc3", "between")]},
            {"op": "append", "markdown": "## End\n\ntail"},
        ]),
    )
    .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(a.applied, 2);
        assert_eq!(a.block_ids.len(), 3);
        assert_eq!(a.block_ids[0], "cccccc3");
        assert_eq!(texts(&read(&y, &frag))[..3], ["one", "between", "two"]);
        run(
            &y,
            &frag,
            json!([{"op": "replace", "block_id": "bbbbbb2", "markdown": "TWO"}]),
        )
        .unwrap_or_else(|e| panic!("{e}"));
        let d = read(&y, &frag);
        assert!(
            d.find_block("bbbbbb2")
                .is_some_and(|b| b.plain_text() == "TWO"),
            "same-kind replacement keeps the id"
        );
        run(&y, &frag, json!([{"op": "delete", "block_id": "cccccc3"}]))
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(read(&y, &frag).find_block("cccccc3").is_none());
    }

    #[test]
    fn deleting_everything_leaves_an_empty_paragraph() {
        let (y, frag) = page(json!([para("aaaaaa1", "only")]));
        run(&y, &frag, json!([{"op": "delete", "block_id": "aaaaaa1"}]))
            .unwrap_or_else(|e| panic!("{e}"));
        let d = read(&y, &frag);
        assert_eq!(d.blocks().len(), 1);
        assert_eq!(d.blocks()[0].kind, "paragraph");
    }

    #[test]
    fn refusals_are_typed_and_atomic() {
        let list = json!({"type": "bulletList", "attrs": {"blockId": "list001"}, "content": [
        {"type": "listItem", "attrs": {"blockId": "item001"}, "content": [para("pitem01", "x")]}]});
        let (y, frag) = page(json!([para("aaaaaa1", "one"), list]));
        let before = y.transact().state_vector();
        let err = run(
            &y,
            &frag,
            json!([
                {"op": "replace_text", "block_id": "aaaaaa1", "find": "one", "replace": "uno"},
                {"op": "delete", "block_id": "item001"},
            ]),
        );
        assert!(
            matches!(err, Err(OpError::NotAllowed { index: 1, .. })),
            "{err:?}"
        );
        assert_eq!(
            y.transact().state_vector(),
            before,
            "a failed batch writes nothing"
        );
        let err = run(&y, &frag, json!([{"op": "delete", "block_id": "aaaaaa2"}]));
        match err {
            Err(OpError::BlockNotFound { nearest, .. }) => assert_eq!(nearest[0], "aaaaaa1"),
            other => panic!("{other:?}"),
        }
        let bad_attr = run(
            &y,
            &frag,
            json!([{"op": "set_attrs", "block_id": "aaaaaa1", "attrs": {"indent": 99}}]),
        );
        assert!(matches!(bad_attr, Err(OpError::InvalidContent { .. })));
        let id_change = run(
            &y,
            &frag,
            json!([{"op": "set_attrs", "block_id": "aaaaaa1", "attrs": {"blockId": "zzzzzz9"}}]),
        );
        assert!(matches!(id_change, Err(OpError::NotAllowed { .. })));
        let missing = run(
            &y,
            &frag,
            json!([{"op": "replace_text", "block_id": "aaaaaa1", "find": "nope", "replace": "x"}]),
        );
        assert!(matches!(missing, Err(OpError::TextNotFound { .. })));
        let hostile = run(
            &y,
            &frag,
            json!([{"op": "append", "blocks": [{"type": "paragraph", "attrs": {"onclick": "x"}}]}]),
        );
        assert!(matches!(hostile, Err(OpError::InvalidContent { .. })));
    }

    #[test]
    fn retyping_a_block_that_holds_unread_content_is_refused_with_unread_content() {
        let quote = json!({"type": "blockquote", "attrs": {"blockId": "quote01"}, "content": [para("qpara01", "q")]});
        let (y, frag) = page(json!([quote, para("aaaaaa1", "one")]));
        {
            let mut txn = y.transact_mut();
            let Some(yrs::XmlOut::Element(q)) = frag.get(&txn, 0) else {
                panic!("no blockquote")
            };
            q.push_back(&mut txn, XmlElementPrelim::empty("futureBlock"));
        }
        let before = y.transact().state_vector();
        let panel =
            json!({"type": "panel", "attrs": {"kind": "info"}, "content": [para("ppara01", "p")]});
        let err = run(
            &y,
            &frag,
            json!([{"op": "replace", "block_id": "quote01", "blocks": [panel]}]),
        );
        let Err(e @ OpError::UnreadContent { index: 0, .. }) = &err else {
            panic!("{err:?}")
        };
        let wire = serde_json::to_value(e).unwrap_or_default();
        assert_eq!(wire["code"], "unread_content");
        assert_eq!(wire["block_id"], "quote01");
        assert_eq!(
            (e.index(), e.hint().as_str()),
            (0, "delete it by id or leave it in place")
        );
        assert_eq!(
            y.transact().state_vector(),
            before,
            "a refused batch writes nothing"
        );
        run(&y, &frag, json!([{"op": "delete", "block_id": "quote01"}]))
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            texts(&read(&y, &frag)),
            ["one"],
            "delete by id removes it with everything inside"
        );
        assert_eq!(frag.len(&y.transact()), 1);
    }

    #[test]
    fn list_items_insert_next_to_list_items() {
        let list = json!({"type": "bulletList", "attrs": {"blockId": "list001"}, "content": [
        {"type": "listItem", "attrs": {"blockId": "item001"}, "content": [para("pitem01", "first")]}]});
        let (y, frag) = page(json!([list]));
        let as_list = json!({"type": "bulletList", "content": [{"type": "listItem", "content": [para("pitem02", "second")]}]});
        run(
            &y,
            &frag,
            json!([{"op": "insert_after", "block_id": "item001", "blocks": [as_list]}]),
        )
        .unwrap_or_else(|e| panic!("{e}"));
        let d = read(&y, &frag);
        assert_eq!(d.blocks().len(), 1);
        assert_eq!(d.blocks()[0].content.len(), 2);
        assert_eq!(d.blocks()[0].content[1].plain_text(), "second");
    }

    #[test]
    fn replace_text_keeps_marks_and_items() {
        let p = json!({"type": "paragraph", "attrs": {"blockId": "aaaaaa1"}, "content": [
        {"type": "text", "text": "Ship "}, {"type": "text", "text": "Friday", "marks": [{"type": "bold"}]},
        {"type": "text", "text": " after "}, {"type": "mention", "attrs": {"email": "a@example.com", "label": "A"}},
        {"type": "text", "text": " review"}]});
        let (y, frag) = page(json!([p, para("bbbbbb2", "untouched")]));
        let items = item_ids(&y, &frag);
        run(&y, &frag, json!([{"op": "replace_text", "block_id": "aaaaaa1", "find": "Friday", "replace": "Monday"}]))
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            item_ids(&y, &frag),
            items,
            "the edited paragraph and its sibling keep their Yjs items"
        );
        let d = read(&y, &frag);
        let c = &d.blocks()[0].content;
        assert_eq!(c[1].text.as_deref(), Some("Monday"));
        assert_eq!(c[1].marks[0].kind, "bold");
        assert_eq!(c[3].kind, "mention");
        let across = run(
            &y,
            &frag,
            json!([{"op": "replace_text", "block_id": "aaaaaa1", "find": "after A", "replace": "x"}]),
        );
        assert!(
            matches!(across, Err(OpError::TextNotFound { .. })),
            "a match never spans an inline atom"
        );
    }

    #[test]
    fn text_splice_keeps_the_text_item() {
        let (y, frag) = page(json!([para("aaaaaa1", "hello wonderful world")]));
        let text_item = |y: &YDoc| {
            let txn = y.transact();
            let Some(yrs::XmlOut::Element(p)) = frag.get(&txn, 0) else {
                panic!("paragraph")
            };
            p.get(&txn, 0).map(|t| format!("{:?}", t.as_ref().id()))
        };
        let before = text_item(&y);
        run(&y, &frag, json!([{"op": "replace_text", "block_id": "aaaaaa1", "find": "wonderful", "replace": "small"}]))
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(text_item(&y), before);
        assert_eq!(texts(&read(&y, &frag)), ["hello small world"]);
    }

    #[test]
    fn derived_ids_resolve_even_after_an_id_is_stored() {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            p.push_back(&mut txn, XmlTextPrelim::new("no id yet"));
        }
        let derived = read(&y, &frag).blocks()[0]
            .block_id()
            .map_or_default(String::from);
        {
            let mut txn = y.transact_mut();
            let Some(yrs::XmlOut::Element(p)) = frag.get(&txn, 0) else {
                panic!("paragraph")
            };
            p.insert_attribute(&mut txn, "blockId", "fromclient1");
        }
        assert_eq!(read(&y, &frag).blocks()[0].block_id(), Some("fromclient1"));
        run(&y, &frag, json!([{"op": "replace_text", "block_id": derived, "find": "no id yet", "replace": "found"}]))
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(texts(&read(&y, &frag)), ["found"]);
    }

    #[test]
    fn diff_reports_changes_in_reading_order() {
        let a = validate(json!({"type": "doc", "content": [para("aaaaaa1", "a"), para("bbbbbb2", "b"), para("cccccc3", "c"), para("dddddd4", "d")]}))
        .unwrap_or_else(|e| panic!("{e}"));
        let b = validate(json!({"type": "doc", "content": [para("aaaaaa1", "a"), para("cccccc3", "C"), para("eeeeee5", "e"), para("dddddd4", "d")]}))
        .unwrap_or_else(|e| panic!("{e}"));
        let kinds: Vec<(ChangeKind, Option<String>)> = diff(&a, &b)
            .into_iter()
            .map(|c| (c.change, c.block_id))
            .collect();
        assert_eq!(
            kinds,
            vec![
                (ChangeKind::Removed, Some("bbbbbb2".into())),
                (ChangeKind::Changed, Some("cccccc3".into())),
                (ChangeKind::Added, Some("eeeeee5".into())),
            ]
        );
        assert_eq!(diff(&a, &a), [] as [omz_docmodel::BlockChange; 0]);
    }

    #[test]
    fn ops_never_grow_a_page_past_the_text_limit() {
        let doc = validate(json!({"type": "doc", "content": [para("aaaaaa1", "one")]}))
            .unwrap_or_else(|e| panic!("{e}"));
        let md = "x".repeat(omz_docmodel::MAX_TEXT + 1);
        let r = omz_docmodel::apply_to_doc(
            &doc,
            &HashMap::default(),
            &ops(json!([{"op": "append", "markdown": md}])),
        );
        match r {
            Err(OpError::InvalidContent { index: 0, error }) => {
                assert_eq!(error.code, omz_docmodel::SchemaErrorCode::TooLarge);
            }
            other => panic!("{:?}", other.map(|r| r.1)),
        }
    }
}
