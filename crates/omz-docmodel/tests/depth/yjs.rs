//! 10 000-deep Yjs pages: every read, render, write and op runs on a 1 MiB stack; deep content stays in Yjs.
use super::{DEEP, assert_bounded, chain, para, push, small, yjs_levels};
use omz_docmodel::{
    BlockOp, Doc, HtmlOpts, MarkdownOpts, OpError, PageRead, WriteSource, apply_ops,
    check_unread_inline, diff, ensure_block_ids, from_markdown_onto, outline, read_full,
    read_with_aliases, read_y, rebase_read, refs, render_html, render_markdown, render_page,
    render_text, to_html, to_markdown, to_text, validate, write_y, write_y_checked,
};
use serde_json::{Value, json};
use yrs::types::xml::XmlFragment;
use yrs::types::xml::XmlOut;
use yrs::{Doc as YDoc, ReadTxn, Text, Transact, XmlElementPrelim, XmlFragmentRef, XmlTextPrelim};

fn ops(v: Value) -> Vec<BlockOp> {
    serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}"))
}

/// `doc` with the first block's text replaced (the top paragraph).
fn with_top(doc: &Doc, text: &str) -> Doc {
    let mut j = doc.to_json();
    j["content"][0]["content"] = json!([{"type": "text", "text": text}]);
    validate(j).unwrap_or_else(|e| panic!("{e}"))
}

fn only_top(text: &str) -> Doc {
    let p = json!({"type": "paragraph", "attrs": {"blockId": "toppara001"}, "content": [{"type": "text", "text": text}]});
    validate(json!({"type": "doc", "content": [p]})).unwrap_or_else(|e| panic!("{e}"))
}

/// Reads and renders the page (its first block reads `top`); every document comes back within `MAX_DEPTH`.
fn reads(y: &YDoc, f: &XmlFragmentRef, top: &str) -> PageRead {
    let read = read_full(&y.transact(), f);
    assert_bounded("read_full", &read.doc);
    assert!(
        read.damage.elements > 0,
        "the deep part is reported: {:?}",
        read.damage
    );
    assert_eq!(read_y(&y.transact(), f), read.doc);
    assert_eq!(read_with_aliases(&y.transact(), f).0, read.doc);
    assert!(render_page(&y.transact(), f).text().contains(top));
    assert!(render_html(&y.transact(), f, &HtmlOpts::default()).contains(top));
    assert!(render_markdown(&y.transact(), f, &MarkdownOpts::default()).contains(top));
    assert!(render_text(&y.transact(), f).contains(top));
    read
}

/// Everything the crate derives from a read document.
fn derived(read: &PageRead) {
    let doc = &read.doc;
    assert!(to_html(doc, &HtmlOpts::default()).contains("top"));
    assert!(to_text(doc).contains("top"));
    let _views = (outline(doc), refs(doc), diff(doc, &with_top(doc, "TOP")));
    assert!(validate(doc.to_json()).is_ok());
    assert_bounded(
        "from_markdown_onto",
        &from_markdown_onto(doc, &to_markdown(doc)),
    );
    let mine = with_top(doc, "TOP");
    assert_eq!(rebase_read(read, &mine, read).as_ref(), Ok(&mine));
}

/// Writes that keep the deep part: the read itself (no change at all), an edit elsewhere, ids, the checked write.
fn writes(y: &YDoc, f: &XmlFragmentRef, read: &PageRead) {
    let sv = y.transact().state_vector();
    write_y(&mut y.transact_mut(), f, &read.doc);
    assert_eq!(
        y.transact().state_vector(),
        sv,
        "saving the read changes nothing"
    );
    check_unread_inline(&y.transact(), f, &read.doc, WriteSource::Json)
        .unwrap_or_else(|e| panic!("{e}"));
    let edited = with_top(&read.doc, "TOP");
    write_y_checked(&mut y.transact_mut(), f, &edited, WriteSource::Json)
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(read_y(&y.transact(), f).blocks()[0].plain_text(), "TOP");
    ensure_block_ids(&mut y.transact_mut(), f);
    let edit = ops(
        json!([{"op": "replace_text", "block_id": "toppara001", "find": "TOP", "replace": "Top"}]),
    );
    apply_ops(&mut y.transact_mut(), f, &edit).unwrap_or_else(|e| panic!("{e}"));
}

/// A whole-page write without the deep block keeps it (reduced holder); a delete by id is refused, typed.
fn drops(y: &YDoc, f: &XmlFragmentRef, levels: usize) {
    write_y(&mut y.transact_mut(), f, &only_top("only"));
    assert_eq!(yjs_levels(&y.transact(), f), levels, "the deep part stays");
    let del = ops(json!([{"op": "delete", "block_id": "lvl0000000"}]));
    match apply_ops(&mut y.transact_mut(), f, &del) {
        Err(OpError::TooDeep {
            index: 0,
            block_id,
            limit: 128,
        }) => assert_eq!(block_id, "lvl0000000"),
        Err(OpError::BlockNotEditable { .. } | OpError::BlockNotFound { .. }) => {}
        other => panic!("delete of a 10 000-level block: {other:?}"),
    }
    assert_eq!(yjs_levels(&y.transact(), f), levels);
}

fn every_entry_point(tags: &'static [&'static str]) {
    small(move || {
        let (y, f, _) = chain(DEEP, tags);
        let levels = yjs_levels(&y.transact(), &f);
        assert_eq!(levels, DEEP + 2);
        let read = reads(&y, &f, "top");
        derived(&read);
        writes(&y, &f, &read);
        assert_eq!(
            yjs_levels(&y.transact(), &f),
            levels,
            "edits elsewhere keep the deep part"
        );
        drops(&y, &f, levels);
        reads(&y, &f, "only");
    });
}

#[test]
fn yjs_10000_nested_blockquotes() {
    every_entry_point(&["blockquote"]);
}

#[test]
fn yjs_10000_nested_lists() {
    every_entry_point(&["bulletList", "listItem"]);
}

#[test]
fn yjs_10000_nested_unknown_elements() {
    every_entry_point(&["futureBlock"]);
}

#[test]
fn yjs_10000_nested_mixed_known_and_unknown() {
    every_entry_point(&["blockquote", "futureBlock", "bulletList", "listItem"]);
}

/// "top", then a paragraph "a<hardBreak>b" whose hard break (an inline atom) hides a 10 000-level chain.
fn hidden_under_atom() -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let p = para(&mut t, &f, "atompara01", "a");
    let br = p.push_back(&mut t, XmlElementPrelim::empty("hardBreak"));
    p.push_back(&mut t, XmlTextPrelim::new("b"));
    let mut el = push(&mut t, &br, "blockquote", 0);
    for i in 1..DEEP {
        el = push(&mut t, &el, "blockquote", i);
    }
    drop(t);
    (y, f)
}

#[test]
fn an_inline_atom_hiding_10000_levels_is_never_deleted() {
    small(|| {
        let (y, f) = hidden_under_atom();
        let levels = yjs_levels(&y.transact(), &f);
        let read = read_full(&y.transact(), &f);
        assert_bounded("read_full", &read.doc);
        let mut j = read.doc.to_json();
        j["content"][1]["content"] = json!([{"type": "text", "text": "ab"}]);
        let next = validate(j).unwrap_or_else(|e| panic!("{e}"));
        let _written = write_y_checked(&mut y.transact_mut(), &f, &next, WriteSource::Json);
        write_y(&mut y.transact_mut(), &f, &next);
        assert_eq!(
            yjs_levels(&y.transact(), &f),
            levels,
            "an edit around the atom keeps it"
        );
        write_y(&mut y.transact_mut(), &f, &only_top("only"));
        assert_eq!(
            yjs_levels(&y.transact(), &f),
            levels,
            "the atom and what it hides stay"
        );
        let del = ops(json!([{"op": "delete", "block_id": "atompara01"}]));
        assert!(matches!(
            apply_ops(&mut y.transact_mut(), &f, &del),
            Err(OpError::TooDeep { .. })
        ));
    });
}

/// "top", then a paragraph whose text run embeds a shared element holding a 10 000-level chain.
fn embedded_in_text() -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(omz_docmodel::FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let p = para(&mut t, &f, "embedpara1", "text");
    let Some(XmlOut::Text(xt)) = p.first_child() else {
        panic!("no text run")
    };
    let mut el = xt.insert_embed(&mut t, 2, XmlElementPrelim::empty("blockquote"));
    for i in 0..DEEP {
        el = push(&mut t, &el, "blockquote", i);
    }
    drop(t);
    (y, f)
}

#[test]
fn a_text_embedding_10000_levels_is_never_deleted() {
    small(|| {
        let (y, f) = embedded_in_text();
        let read = read_full(&y.transact(), &f);
        assert_bounded("read_full", &read.doc);
        assert!(to_text(&read.doc).contains("text"));
        write_y(&mut y.transact_mut(), &f, &only_top("only"));
        assert!(
            read_y(&y.transact(), &f).blocks().len() == 2,
            "the paragraph stays: {:?}",
            read_y(&y.transact(), &f)
        );
        let del = ops(json!([{"op": "delete", "block_id": "embedpara1"}]));
        assert!(matches!(
            apply_ops(&mut y.transact_mut(), &f, &del),
            Err(OpError::TooDeep { .. })
        ));
        assert_eq!(f.len(&y.transact()), 2);
    });
}
