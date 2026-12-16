// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! U+0000: `validate` and `check_storable` refuse it with `invalid_character`; every reader removes it and the
//! Yjs read counts it; ops never store it.
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::{doc_storable, storable, storable_json};
use omz_docmodel::{
    BlockOp, ConfluenceCtx, FRAGMENT, HtmlOpts, NoteKind, OpError, SchemaErrorCode, apply_ops,
    check_storable, from_confluence_storage, from_html, from_html_noted, from_markdown,
    from_markdown_noted, read_full, render_text, to_html, validate, validate_blocks,
};
use serde_json::{Value, json};
use yrs::types::xml::XmlOut;
use yrs::{
    Any, Doc as YDoc, GetString, Text, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim,
};

fn doc(content: Value) -> Value {
    json!({"type": "doc", "content": [content]})
}

fn para(inline: Value) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": "pnul000001"}, "content": [inline]})
}

#[test]
fn validate_refuses_nul_in_every_string() {
    let link = |href: &str| json!({"type": "text", "text": "x", "marks": [{"type": "link", "attrs": {"href": href}}]});
    let cases = [
        (
            doc(para(json!({"type": "text", "text": "a\u{0}b"}))),
            "/content/0/content/0",
        ),
        (
            doc(para(link("https://a.example/\u{0}"))),
            "/content/0/content/0",
        ),
        (
            doc(para(
                json!({"type": "text", "text": "x", "marks": [{"type": "bo\u{0}ld"}]}),
            )),
            "/content/0/content/0",
        ),
        (
            doc(para(
                json!({"type": "mention", "attrs": {"email": "a@b.c", "label": "A\u{0}"}}),
            )),
            "/content/0/content/0",
        ),
        (
            doc(json!({"type": "codeBlock", "attrs": {"title": "t\u{0}"}})),
            "/content/0",
        ),
        (
            doc(json!({"type": "paragraph", "attrs": {"blockId": "pnul000001", "x\u{0}": 1}})),
            "/content/0",
        ),
        (
            doc(json!({"type": "paragraph", "attrs": {"textAlign": ["\u{0}"]}})),
            "/content/0",
        ),
        (doc(json!({"type": "para\u{0}graph"})), "/content/0"),
        (
            doc(json!({"type": "paragraph", "extra\u{0}": 1})),
            "/content/0",
        ),
    ];
    for (json, path) in cases {
        let err = validate(json.clone())
            .err()
            .unwrap_or_else(|| panic!("accepted {json}"));
        assert_eq!(
            (err.code, err.path.as_str()),
            (SchemaErrorCode::InvalidCharacter, path),
            "{json}: {err:?}"
        );
        assert!(storable(&err.message), "the message echoes U+0000: {err:?}");
    }
    let blocks = validate_blocks(
        vec![json!({"type": "paragraph", "content": [{"type": "text", "text": "\u{0}"}]})],
        "/b",
    );
    assert_eq!(
        blocks.err().map(|e| (e.code, e.path)),
        Some((SchemaErrorCode::InvalidCharacter, "/b/0/content/0".into()))
    );
    assert!(
        validate(doc(para(
            json!({"type": "text", "text": "a\u{1}\u{1f}\u{7f}\u{fffe}\u{10ffff}b"})
        )))
        .is_ok()
    );
}

#[test]
fn check_storable_refuses_only_nul() {
    assert!(
        check_storable("a\u{1}\u{8}\u{1f}\u{7f}\u{85}\u{feff}\u{fffe}\u{ffff}\u{10ffff} <script>")
            .is_ok()
    );
    let err = check_storable("é\u{0}x")
        .err()
        .unwrap_or_else(|| panic!("U+0000 accepted"));
    assert_eq!(
        (err.code, err.path.as_str()),
        (SchemaErrorCode::InvalidCharacter, "/")
    );
    assert!(err.message.contains("character 1"), "{}", err.message);
}

#[test]
fn markdown_and_html_readers_remove_nul() {
    let md = "# T\u{0}itle\n\na\u{0}b *c\u{0}* [l\u{0}](https://a.example/x) `c\u{0}`\n\n```r\u{0}s\nx\u{0}y\n```\n";
    let html = "<h1>T\u{0}itle</h1><p>a\u{0}b &#0; <a href=\"https://a.example/\u{0}\">l</a></p><pre>x\u{0}</pre>";
    let docs = [
        from_markdown(md),
        from_markdown_noted(md).0,
        from_html(html),
        from_html_noted(html).0,
    ];
    for d in docs {
        doc_storable(&d).unwrap_or_else(|e| panic!("{e}: {:?}", d.to_json()));
        assert!(storable(&to_html(&d, &HtmlOpts::default())));
    }
}

#[test]
fn confluence_removes_nul_and_notes_the_count() {
    let body = "<p>a\u{0}b</p><ac:structured-macro ac:name=\"code\"><ac:parameter ac:name=\"title\">t\u{0}</ac:parameter>\
        <ac:plain-text-body><![CDATA[x\u{0}y]]></ac:plain-text-body></ac:structured-macro>\
        <ac:structured-macro ac:name=\"excerpt\"><ac:parameter ac:name=\"name\">n\u{0}</ac:parameter>\
        <ac:rich-text-body><p>e</p></ac:rich-text-body></ac:structured-macro>\
        <p><ac:link><ri:page ri:content-title=\"P\u{0}age\" /></ac:link></p>";
    let ctx = ConfluenceCtx {
        space_key: "WT".into(),
        content_id: "1".into(),
        ..ConfluenceCtx::default()
    };
    let imp = from_confluence_storage(body, &ctx);
    storable_json(&serde_json::to_value(&imp).unwrap_or_default())
        .unwrap_or_else(|e| panic!("{e}"));
    doc_storable(&imp.doc).unwrap_or_else(|e| panic!("{e}"));
    let note = imp
        .notes
        .iter()
        .find(|n| n.name == "text.nul")
        .unwrap_or_else(|| panic!("no note: {:?}", imp.notes));
    assert_eq!(
        (note.kind, note.detail.as_str()),
        (
            NoteKind::Lossy,
            "5 U+0000 (NUL) characters were removed (they cannot be stored)"
        )
    );
    let clean = from_confluence_storage("<p>ab</p>", &ctx);
    assert!(clean.notes.iter().all(|n| n.name != "text.nul"));
}

fn any(v: Value) -> Any {
    Any::from_json(&v.to_string()).unwrap_or_else(|e| panic!("{e}"))
}

/// paragraph `a\0b`, a code block with a NUL title and text, a mention with a NUL label, a link with a NUL URL,
/// an image with a NUL alt, a text run that is only U+0000.
fn nul_page() -> YDoc {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut txn = y.transact_mut();
    let p = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
    p.insert_attribute(&mut txn, "blockId", "pnul000001");
    let t = p.push_back(&mut txn, XmlTextPrelim::new("a\u{0}b "));
    let link = [(
        "link".into(),
        any(json!({"href": "https://a.example/\u{0}"})),
    )]
    .into_iter()
    .collect();
    let at = t.len(&txn);
    t.insert_with_attributes(&mut txn, at, "linked", link);
    let m = p.push_back(&mut txn, XmlElementPrelim::empty("mention"));
    m.insert_attribute(&mut txn, "email", "ana@x.example");
    m.insert_attribute(&mut txn, "label", "A\u{0}na");
    let c = frag.push_back(&mut txn, XmlElementPrelim::empty("codeBlock"));
    c.insert_attribute(&mut txn, "blockId", "cnul000001");
    c.insert_attribute(&mut txn, "title", "t\u{0}");
    c.push_back(&mut txn, XmlTextPrelim::new("x\u{0}\u{0}"));
    let i = frag.push_back(&mut txn, XmlElementPrelim::empty("image"));
    i.insert_attribute(&mut txn, "blockId", "inul000001");
    i.insert_attribute(&mut txn, "alt", "\u{0}");
    let q = frag.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
    q.insert_attribute(&mut txn, "blockId", "pnul000002");
    q.push_back(&mut txn, XmlTextPrelim::new("\u{0}"));
    drop(txn);
    y
}

#[test]
fn yjs_read_removes_and_counts_nul() {
    let y = nul_page();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let txn = y.transact();
    let read = read_full(&txn, &frag);
    doc_storable(&read.doc).unwrap_or_else(|e| panic!("{e}: {:?}", read.doc.to_json()));
    assert!(storable(&render_text(&txn, &frag)));
    let d = &read.damage;
    assert_eq!((d.nul_removed, d.attrs_reset), (7, 1), "{d:?}");
    assert_eq!(
        d.attr_fixes.get("pnul000001").map(String::as_str),
        Some("attr `href` reset")
    );
    assert!(!d.is_empty() && storable_json(&serde_json::to_value(d).unwrap_or_default()).is_ok());
    let code = read
        .doc
        .find_block("cnul000001")
        .map(|c| (c.attrs["title"].clone(), c.plain_text()));
    assert_eq!(code, Some((json!("t"), "x".to_string())));
}

fn string_of(txn: &yrs::Transaction<'_>, c: XmlOut) -> String {
    match c {
        XmlOut::Element(e) => e.get_string(txn),
        XmlOut::Text(t) => t.get_string(txn),
        XmlOut::Fragment(f) => f.get_string(txn),
    }
}

#[test]
fn ops_never_store_nul() {
    let y = nul_page();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let op =
        |v: Value| -> Vec<BlockOp> { serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}")) };
    let run = |ops: &[BlockOp]| apply_ops(&mut y.transact_mut(), &frag, ops);
    let set =
        op(json!([{"op": "set_attrs", "block_id": "cnul000001", "attrs": {"title": "x\u{0}"}}]));
    assert!(matches!(run(&set), Err(OpError::InvalidContent { .. })));
    let edit = op(
        json!([{"op": "replace_text", "block_id": "cnul000001", "find": "x", "replace": "y\u{0}z"}]),
    );
    run(&edit).unwrap_or_else(|e| panic!("{e:?}"));
    let add = op(json!([{"op": "append", "markdown": "n\u{0}ew"}]));
    run(&add).unwrap_or_else(|e| panic!("{e:?}"));
    let txn = y.transact();
    let kids: Vec<String> = frag.children(&txn).map(|c| string_of(&txn, c)).collect();
    assert!(
        kids.iter().all(|k| !k.contains("y\u{0}z"))
            && kids.last().is_some_and(|k| !k.contains('\u{0}')),
        "{kids:?}"
    );
    let read = read_full(&txn, &frag);
    doc_storable(&read.doc).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        read.doc
            .find_block("cnul000001")
            .map(omz_docmodel::Node::plain_text),
        Some("yz".to_string())
    );
}
