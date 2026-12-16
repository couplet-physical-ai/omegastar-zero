//! Pages holding content the server cannot read as stored (a block missing a required attr, an inline atom
//! missing one, an element from a newer schema): reads stay valid, ops elsewhere never delete it, ops on it fail.
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
use omz_docmodel::{
    BlockOp, Doc, FRAGMENT, Kept, KeptWhy, OpError, WriteSource, apply_ops, outline, read_full,
    read_y, refs, to_text, validate, write_y_checked,
};
use serde_json::{Value, json};
use yrs::types::xml::XmlFragment;
use yrs::{
    Doc as YDoc, GetString, ReadTxn, Transact, Xml, XmlElementPrelim, XmlFragmentRef, XmlOut,
    XmlTextPrelim,
};

#[cfg(test)]
fn para(
    txn: &mut yrs::TransactionMut<'_>,
    frag: &XmlFragmentRef,
    id: &str,
    text: &str,
) -> yrs::XmlElementRef {
    let p = frag.push_back(txn, XmlElementPrelim::empty("paragraph"));
    p.insert_attribute(txn, "blockId", id);
    p.push_back(txn, XmlTextPrelim::new(text));
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    /// heading, p1, linkCard without url, paragraph with an entityLink missing kind and id, p2, an unknown future block.
    fn damaged_page() -> (YDoc, XmlFragmentRef) {
        let y = YDoc::new();
        let frag = y.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = y.transact_mut();
            let h = frag.push_back(&mut txn, XmlElementPrelim::empty("heading"));
            h.insert_attribute(&mut txn, "blockId", "hdamaged01");
            h.insert_attribute(&mut txn, "level", 2);
            h.push_back(&mut txn, XmlTextPrelim::new("Status"));
            para(&mut txn, &frag, "p1aaaaaaaa", "first");
            let lc = frag.push_back(&mut txn, XmlElementPrelim::empty("linkCard"));
            lc.insert_attribute(&mut txn, "blockId", "lcbad00001");
            let pb = para(&mut txn, &frag, "pbad000001", "hi ");
            let m = pb.push_back(&mut txn, XmlElementPrelim::empty("entityLink"));
            m.insert_attribute(&mut txn, "label", "@Ana");
            pb.push_back(&mut txn, XmlTextPrelim::new(" there"));
            para(&mut txn, &frag, "p2aaaaaaaa", "second");
            let f = frag.push_back(&mut txn, XmlElementPrelim::empty("futureBlock"));
            f.insert_attribute(&mut txn, "blockId", "future0001");
        }
        (y, frag)
    }

    fn tags(y: &YDoc, frag: &XmlFragmentRef) -> Vec<String> {
        let txn = y.transact();
        frag.children(&txn)
            .map(|c| match c {
                XmlOut::Element(e) => e.tag().to_string(),
                XmlOut::Fragment(_) | XmlOut::Text(_) => "#text".into(),
            })
            .collect()
    }

    /// Every top-level Yjs element as (tag, stored blockId): what must not drift across writes.
    fn shape(y: &YDoc, frag: &XmlFragmentRef) -> Vec<(String, Option<String>)> {
        let txn = y.transact();
        let id =
            |e: &yrs::XmlElementRef| e.get_attribute(&txn, "blockId").map(|v| v.to_string(&txn));
        frag.children(&txn)
            .filter_map(|c| {
                if let XmlOut::Element(e) = c {
                    Some((e.tag().to_string(), id(&e)))
                } else {
                    None
                }
            })
            .collect()
    }

    /// pbad000001 as stored: its text runs, `[tag]` per element.
    fn pbad_line(y: &YDoc, frag: &XmlFragmentRef) -> String {
        let txn = y.transact();
        let Some(p) = pbad(&txn, frag) else {
            return String::new();
        };
        p.children(&txn)
            .map(|c| match c {
                XmlOut::Element(e) => format!("[{}]", e.tag()),
                XmlOut::Text(t) => t.get_string(&txn),
                XmlOut::Fragment(_) => String::new(),
            })
            .collect()
    }

    fn pbad<T: ReadTxn>(txn: &T, frag: &XmlFragmentRef) -> Option<yrs::XmlElementRef> {
        frag.children(txn).find_map(|c| match c {
            XmlOut::Element(e)
                if e.get_attribute(txn, "blockId")
                    .is_some_and(|v| v.to_string(txn) == "pbad000001") =>
            {
                Some(e)
            }
            XmlOut::Element(_) | XmlOut::Fragment(_) | XmlOut::Text(_) => None,
        })
    }

    fn link_count(y: &YDoc, frag: &XmlFragmentRef) -> usize {
        let txn = y.transact();
        let Some(p) = pbad(&txn, frag) else { return 0 };
        p.children(&txn)
            .filter(|c| matches!(c, XmlOut::Element(e) if e.tag().as_ref() == "entityLink"))
            .count()
    }

    fn run(y: &YDoc, frag: &XmlFragmentRef, ops: Value) -> Result<omz_docmodel::Applied, OpError> {
        let ops: Vec<BlockOp> = serde_json::from_value(ops).unwrap_or_else(|e| panic!("{e}"));
        apply_ops(&mut y.transact_mut(), frag, &ops)
    }

    const ALL: [&str; 6] = [
        "heading",
        "paragraph",
        "linkCard",
        "paragraph",
        "paragraph",
        "futureBlock",
    ];

    #[test]
    fn reads_stay_valid_and_report_damage() {
        let (y, frag) = damaged_page();
        let read = read_full(&y.transact(), &frag);
        assert!(validate(read.doc.to_json()).is_ok());
        let ids: Vec<Option<&str>> = read.doc.blocks().iter().map(|b| b.block_id()).collect();
        assert_eq!(
            ids,
            [
                Some("hdamaged01"),
                Some("p1aaaaaaaa"),
                Some("pbad000001"),
                Some("p2aaaaaaaa")
            ]
        );
        assert!(read.damage.unreadable.contains_key("lcbad00001"));
        assert!(read.damage.lossy.contains_key("pbad000001"));
        let doc = read_y(&y.transact(), &frag);
        assert_eq!(to_text(&doc), "Status\nfirst\nhi @Ana there\nsecond");
        assert_eq!(outline(&doc).len(), 1);
        assert_eq!(outline(&doc)[0].text, "Status");
        assert!(
            refs(&doc).entities.is_empty(),
            "an entityLink without kind and id is text, not an entity ref"
        );
    }

    #[test]
    fn ops_elsewhere_keep_unreadable_content() {
        let (y, frag) = damaged_page();
        run(&y, &frag, json!([{"op": "replace_text", "block_id": "p2aaaaaaaa", "find": "second", "replace": "2nd"}]))
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(tags(&y, &frag), ALL);
        assert_eq!(link_count(&y, &frag), 1);
        run(
            &y,
            &frag,
            json!([
                {"op": "insert_after", "block_id": "p1aaaaaaaa", "markdown": "new"},
                {"op": "delete", "block_id": "p2aaaaaaaa"},
                {"op": "set_attrs", "block_id": "pbad000001", "attrs": {"textAlign": "center"}},
                {"op": "append", "markdown": "tail"},
            ]),
        )
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            tags(&y, &frag),
            [
                "heading",
                "paragraph",
                "paragraph",
                "linkCard",
                "paragraph",
                "futureBlock",
                "paragraph"
            ]
        );
        assert_eq!(
            link_count(&y, &frag),
            1,
            "set_attrs on the damaged paragraph keeps its entityLink element"
        );
    }

    #[test]
    fn ops_on_damaged_blocks_fail_typed() {
        let (y, frag) = damaged_page();
        let before = y.transact().state_vector();
        let on_card = run(
            &y,
            &frag,
            json!([{"op": "set_attrs", "block_id": "lcbad00001", "attrs": {"url": "https://x.y"}}]),
        );
        assert!(
            matches!(on_card, Err(OpError::BlockNotEditable { index: 0, .. })),
            "{on_card:?}"
        );
        let text = run(
            &y,
            &frag,
            json!([
                {"op": "replace_text", "block_id": "p1aaaaaaaa", "find": "first", "replace": "1st"},
                {"op": "replace_text", "block_id": "pbad000001", "find": "there", "replace": "here"},
            ]),
        );
        match &text {
            Err(
                e @ OpError::BlockNotEditable {
                    index: 1, reason, ..
                },
            ) => {
                assert!(reason.contains("entityLink"), "{reason}");
                assert_ne!(e.hint(), "");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            y.transact().state_vector(),
            before,
            "refused batches write nothing"
        );
        let gone = run(
            &y,
            &frag,
            json!([{"op": "replace", "block_id": "pbad000001", "markdown": "rewritten"}]),
        );
        match &gone {
            Err(
                e @ OpError::UnreadContent {
                    index: 0,
                    block_id,
                    reason,
                },
            ) if block_id == "pbad000001" => {
                assert!(reason.contains("`@Ana`"), "{reason}");
                assert_eq!(e.hint(), "delete it by id or leave it in place");
            }
            other => panic!("a replace dropping the entityLink's text must be refused: {other:?}"),
        }
        assert_eq!(
            y.transact().state_vector(),
            before,
            "refused batches write nothing"
        );
        assert_eq!(tags(&y, &frag), ALL);
        assert_eq!(link_count(&y, &frag), 1);
    }

    /// The entityLink reads as `@Ana`: a replacement that keeps that text keeps the element there (no second `@Ana`).
    #[test]
    fn replace_keeps_a_lossy_link_where_its_text_stands() {
        for (markdown, want) in [
            ("hi @Ana now", "hi [entityLink] now"),
            ("yo @Ana there", "yo [entityLink] there"),
        ] {
            let (y, frag) = damaged_page();
            run(
                &y,
                &frag,
                json!([{"op": "replace", "block_id": "pbad000001", "markdown": markdown}]),
            )
            .unwrap_or_else(|e| panic!("`{markdown}`: {e}"));
            assert_eq!(pbad_line(&y, &frag), want);
            assert_eq!(link_count(&y, &frag), 1);
            let doc = read_y(&y.transact(), &frag);
            assert!(
                doc.find_block("pbad000001")
                    .is_some_and(|b| b.plain_text() == markdown),
                "one `@Ana`"
            );
        }
    }

    fn json_write(y: &YDoc, frag: &XmlFragmentRef, doc: &Doc) -> Vec<Kept> {
        let written = write_y_checked(&mut y.transact_mut(), frag, doc, WriteSource::Json);
        written.unwrap_or_else(|e| panic!("{e}")).kept
    }

    fn kept(list: &[(&str, KeptWhy)]) -> Vec<Kept> {
        list.iter()
            .map(|(id, why)| Kept {
                id: id.to_string(),
                why: *why,
            })
            .collect()
    }

    /// The page dropped by a whole-page write: the unread blocks and the holder (reduced to its entityLink, id and type
    /// kept) stay first, in order, and the write names them. Repeating it changes nothing; neither drifts.
    #[test]
    fn full_document_write_keeps_unreadable_elements_first() {
        let (y, frag) = damaged_page();
        let doc = validate(json!({"type": "doc", "content": [
        {"type": "heading", "attrs": {"level": 1, "blockId": "newhead001"}, "content": [{"type": "text", "text": "New"}]},
        {"type": "paragraph", "attrs": {"blockId": "newpara001"}, "content": [{"type": "text", "text": "body"}]}]}))
    .unwrap_or_else(|e| panic!("{e}"));
        let first = json_write(&y, &frag, &doc);
        let unread = [
            ("lcbad00001", KeptWhy::UnreadBlock),
            ("pbad000001", KeptWhy::UnreadInline),
        ];
        assert_eq!(
            first,
            kept(&[unread[0], unread[1], ("future0001", KeptWhy::Unknown)])
        );
        assert_eq!(
            tags(&y, &frag),
            [
                "linkCard",
                "paragraph",
                "futureBlock",
                "heading",
                "paragraph"
            ]
        );
        assert_eq!(
            (link_count(&y, &frag), pbad_line(&y, &frag)),
            (1, "[entityLink]".to_string())
        );
        let read = read_full(&y.transact(), &frag);
        let blocks: Vec<(Option<&str>, String)> = read
            .doc
            .blocks()
            .iter()
            .map(|b| (b.block_id(), b.plain_text()))
            .collect();
        let want = [
            ("pbad000001", "@Ana"),
            ("newhead001", "New"),
            ("newpara001", "body"),
        ];
        assert_eq!(blocks, want.map(|(id, t)| (Some(id), t.to_string())));
        assert!(
            read.damage.lossy.contains_key("pbad000001"),
            "{:?}",
            read.damage
        );
        let (sv, shape0) = (y.transact().state_vector(), shape(&y, &frag));
        for _ in 0..5 {
            assert_eq!(
                json_write(&y, &frag, &doc),
                first,
                "the same write names the same kept elements"
            );
            assert_eq!(
                shape(&y, &frag),
                shape0,
                "one holder, no drift, no accumulation"
            );
            assert_eq!(
                y.transact().state_vector(),
                sv,
                "an identical write changes nothing"
            );
        }
        assert_eq!(link_count(&y, &frag), 1);
        let wire = serde_json::to_value(
            write_y_checked(&mut y.transact_mut(), &frag, &doc, WriteSource::Json).ok(),
        );
        assert_eq!(
            wire.unwrap_or_default()["kept"][1],
            json!({"id": "pbad000001", "why": "unread_inline"})
        );
        let again = read_y(&y.transact(), &frag);
        assert_eq!(
            json_write(&y, &frag, &again),
            kept(&[unread[0], ("future0001", KeptWhy::Unknown)])
        );
    }

    #[test]
    fn unknown_elements_are_reported_with_handles() {
        let (y, frag) = damaged_page();
        {
            let mut txn = y.transact_mut();
            frag.push_back(&mut txn, XmlElementPrelim::empty("futureChart"));
            let Some(XmlOut::Element(p1)) = frag.get(&txn, 1) else {
                panic!("p1")
            };
            p1.push_back(&mut txn, XmlElementPrelim::empty("futureChip"));
        }
        let read = read_full(&y.transact(), &frag);
        assert!(validate(read.doc.to_json()).is_ok());
        let handles: Vec<(&str, Option<&str>, &str)> = read
            .damage
            .unknown
            .iter()
            .map(|u| (u.tag.as_str(), u.in_block.as_deref(), u.handle.as_str()))
            .collect();
        assert_eq!(
            handles,
            [
                ("futureChip", Some("p1aaaaaaaa"), "futureChip@1.1"),
                ("futureBlock", None, "future0001"),
                ("futureChart", None, "futureChart@6"),
            ]
        );
        assert_eq!(read.damage.unknown[2].path, [6]);
        assert_eq!(
            read.damage.elements, 5,
            "linkCard, entityLink, futureChip, futureBlock, futureChart"
        );
        let json = serde_json::to_value(&read.damage).unwrap_or_default();
        assert_eq!(json["elements"], 5);
        let on_future = run(
            &y,
            &frag,
            json!([{"op": "delete", "block_id": "future0001"}]),
        );
        assert!(
            matches!(on_future, Err(OpError::BlockNotEditable { .. })),
            "{on_future:?}"
        );
        run(&y, &frag, json!([{"op": "append", "markdown": "more"}]))
            .unwrap_or_else(|e| panic!("{e}"));
        let after = read_full(&y.transact(), &frag);
        assert_eq!(
            after.damage.unknown.len(),
            3,
            "a write keeps every unknown element"
        );
        assert_eq!(after.damage.elements, 5);
    }
}
