// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Review-1 repros for nested lists, list items and columns (finding 1) and big integers (finding 6).
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
use super::harness::{diff, items};
use omz_docmodel::{
    Applied, BlockOp, Doc, FRAGMENT, MarkdownOpts, OpError, apply_ops, apply_to_doc,
    from_markdown_onto, read_y, to_markdown_with, validate, write_y,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{Doc as YDoc, GetString, ReadTxn, Transact, XmlFragmentRef};

pub(crate) fn p(id: &str, t: &str) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": t}]})
}

pub(crate) fn load(page: Value) -> (YDoc, XmlFragmentRef, Doc) {
    let doc = validate(page).unwrap_or_else(|e| panic!("{e}"));
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &f, &doc);
    let read = read_y(&y.transact(), &f);
    assert_eq!(read, doc, "the page reads back as written");
    (y, f, read)
}

/// Runs `ops` through Yjs and through the model; both must agree, and the Yjs read must equal the model.
pub(crate) fn op(y: &YDoc, f: &XmlFragmentRef, v: Value) -> Result<Applied, OpError> {
    let ops: Vec<BlockOp> = serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}"));
    let before = read_y(&y.transact(), f);
    let model = apply_to_doc(&before, &HashMap::new(), &ops);
    let real = apply_ops(&mut y.transact_mut(), f, &ops);
    let after = read_y(&y.transact(), f);
    match &model {
        Ok((want, _)) => assert_eq!(&after, want, "{}", diff(want, &after)),
        Err(_) => assert_eq!(after, before),
    }
    assert!(
        validate(after.to_json()).is_ok(),
        "{:?}",
        validate(after.to_json()).err()
    );
    assert_eq!(model.map(|m| m.1), real);
    real
}

/// The tags of every element at any depth, in document order.
pub(crate) fn tags(y: &YDoc, f: &XmlFragmentRef) -> Vec<String> {
    fn walk<T: ReadTxn, F: XmlFragment>(txn: &T, p: &F, out: &mut Vec<String>) {
        for c in p.children(txn) {
            if let XmlOut::Element(e) = c {
                out.push(e.tag().to_string());
                walk(txn, &e, out);
            }
        }
    }
    let txn = y.transact();
    let mut out = Vec::new();
    walk(&txn, f, &mut out);
    out
}

fn count(y: &YDoc, f: &XmlFragmentRef, tag: &str) -> usize {
    tags(y, f).iter().filter(|t| *t == tag).count()
}

fn item(id: &str, para: Value, more: Vec<Value>) -> Value {
    let mut content = vec![para];
    content.extend(more);
    json!({"type": "listItem", "attrs": {"blockId": id}, "content": content})
}

fn list(id: &str, items: Vec<Value>) -> Value {
    json!({"type": "bulletList", "attrs": {"blockId": id}, "content": items})
}

/// before, [parent item [nested list of `n` items]], after (`zz_review2/5`).
pub(crate) fn nested(n: usize) -> Value {
    let kids: Vec<Value> = (0..n)
        .map(|i| {
            item(
                &format!("item00000{}", i + 2),
                p(&format!("para00000{}", i + 2), &format!("child {i}")),
                vec![],
            )
        })
        .collect();
    json!({"type": "doc", "content": [
        p("before0001", "before"),
        list("list000001", vec![item("item000001", p("para000001", "parent item"), vec![list("list000002", kids)])]),
        p("after00001", "after")]})
}

#[test]
fn r10_edit_in_nested_item_keeps_one_nested_list() {
    let (y, f, _) = load(nested(1));
    let before = items(&y, &f);
    op(&y, &f, json!([{"op": "replace_text", "block_id": "para000002", "find": "child", "replace": "CHILD"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        count(&y, &f, "bulletList"),
        2,
        "nested list duplicated in Yjs"
    );
    assert_eq!(items(&y, &f), before, "every element keeps its Yjs item");
}

#[test]
fn r10b_markdown_write_back_of_nested_item_keeps_one_nested_list() {
    let (y, f, doc) = load(nested(1));
    let md = to_markdown_with(
        &doc,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    );
    let next = from_markdown_onto(&doc, &md.replace("child 0", "child 0 edited"));
    write_y(&mut y.transact_mut(), &f, &next);
    assert_eq!(read_y(&y.transact(), &f), next);
    assert_eq!(
        count(&y, &f, "bulletList"),
        2,
        "nested list duplicated in Yjs"
    );
}

#[test]
fn r10c_parent_item_edit_keeps_two_item_nested_list() {
    let (y, f, _) = load(nested(2));
    let before = items(&y, &f);
    op(&y, &f, json!([{"op": "replace_text", "block_id": "para000001", "find": "parent", "replace": "Parent"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(count(&y, &f, "bulletList"), 2);
    assert_eq!(items(&y, &f), before);
}

#[test]
fn r11_edit_inside_columns_keeps_two_columns() {
    let (y, f, _) = load(columns());
    op(&y, &f, json!([{"op": "replace_text", "block_id": "left000001", "find": "left", "replace": "LEFT"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        count(&y, &f, "column"),
        2,
        "columns element now holds more columns"
    );
}

pub(crate) fn columns() -> Value {
    json!({"type": "doc", "content": [{"type": "columns", "attrs": {"blockId": "cols000001"}, "content": [
        {"type": "column", "content": [p("left000001", "left")]},
        {"type": "column", "content": [p("right00001", "right")]}]}]})
}

#[test]
fn r12_edit_in_item_keeps_its_blockquote() {
    let quote = json!({"type": "blockquote", "attrs": {"blockId": "quote00001"}, "content": [p("qpara00001", "quoted")]});
    let (y, f, _) = load(
        json!({"type": "doc", "content": [list("list000001", vec![item("item000001", p("para000001", "item text"), vec![quote])])]}),
    );
    let before = items(&y, &f);
    op(&y, &f, json!([{"op": "replace_text", "block_id": "para000001", "find": "item", "replace": "ITEM"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(count(&y, &f, "blockquote"), 1);
    assert_eq!(items(&y, &f), before);
}

#[test]
fn replacing_an_items_first_paragraph_keeps_the_item_valid() {
    let (y, f, _) = load(nested(2));
    op(&y, &f, json!([{"op": "replace", "block_id": "para000001", "blocks": [p("newpara001", "parent item v2")]}]))
        .unwrap_or_else(|e| panic!("{e}"));
    let got: Vec<String> = tags(&y, &f);
    assert_eq!(
        got[..5],
        [
            "paragraph",
            "bulletList",
            "listItem",
            "paragraph",
            "bulletList"
        ],
        "{got:?}"
    );
}

#[test]
fn deleting_a_nested_list_removes_it() {
    let (y, f, _) = load(nested(2));
    op(&y, &f, json!([{"op": "delete", "block_id": "list000002"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(count(&y, &f, "bulletList"), 1);
    assert!(read_y(&y.transact(), &f).find_block("list000002").is_none());
}

#[test]
fn unsafe_integers_are_refused_and_safe_ones_round_trip() {
    let file = |size: Value| json!({"type": "doc", "content": [{"type": "file", "attrs": {"blockId": "file000001", "blobId": super::generate::UUID, "name": "big.bin", "size": size}}]});
    assert!(
        validate(file(json!(9_007_199_254_740_993u64))).is_err(),
        "2^53+1 is not a JS safe integer"
    );
    assert!(validate(file(json!(9_007_199_254_740_992u64))).is_err());
    let (y, f, doc) = load(file(json!(9_007_199_254_740_991u64)));
    assert_eq!(
        doc.blocks()[0].attrs["size"],
        json!(9_007_199_254_740_991u64)
    );
    assert!(f.get_string(&y.transact()).contains("9007199254740991"));
}

/// Yjs states from the review cases, for the y-tiptap check (`y_tiptap_accepts_every_generated_state`).
pub(crate) fn interop_states() -> Vec<(String, Value)> {
    let mut out = Vec::new();
    let mut add = |name: &str, page: Value, ops: Value| {
        let (y, f, _) = load(page);
        if !ops.is_null() {
            let _outcome = op(&y, &f, ops);
        }
        out.push((name.to_string(), super::interop_case(&y, &f)));
    };
    add(
        "columns_after_edit",
        columns(),
        json!([{"op": "replace_text", "block_id": "left000001", "find": "left", "replace": "LEFT"}]),
    );
    add(
        "replace_item_first_para",
        nested(2),
        json!([{"op": "replace", "block_id": "para000001", "blocks": [p("newpara001", "v2")]}]),
    );
    add(
        "nested_dup",
        nested(2),
        json!([{"op": "replace_text", "block_id": "para000001", "find": "parent", "replace": "Parent"}]),
    );
    add(
        "delete_nested",
        nested(2),
        json!([{"op": "delete", "block_id": "list000002"}]),
    );
    let big = json!({"type": "doc", "content": [{"type": "file", "attrs": {"blockId": "file000001", "blobId": super::generate::UUID, "size": 9_007_199_254_740_991u64}}]});
    add("bigint_size", big, Value::Null);
    out.extend(super::regress_deep::interop_states());
    out
}

/// Astral edits by id (`replace_text`, replace) on Utf16 and Bytes pages: the stored text is the request, no U+FFFD,
/// and a UTF-16 peer replaying the op's update from the old state reads the same (no cut inside a surrogate pair).
#[test]
fn astral_ops_never_split_a_surrogate_pair() {
    use omz_docmodel::{FRAGMENT, apply_ops, write_y};
    use yrs::updates::decoder::Decode;
    use yrs::{GetString, OffsetKind, Options, StateVector, Update};
    let cases = [
        ("a😀b", "😀", "😁"),
        ("🇺🇸 flag", "🇺🇸", "🇺🇦"),
        ("𠀀𠀁", "𠀁", "𠀂"),
        ("ok 👍🏻", "🏻", "🏿"),
    ];
    for ((text, find, with), utf16) in cases.iter().flat_map(|c| [(c, true), (c, false)]) {
        let kind = if utf16 {
            OffsetKind::Utf16
        } else {
            OffsetKind::Bytes
        };
        for by in ["replace_text", "replace"] {
            let y = YDoc::with_options(Options {
                offset_kind: kind,
                ..Options::default()
            });
            let f = y.get_or_insert_xml_fragment(FRAGMENT);
            let doc = validate(json!({"type": "doc", "content": [p("astralp01x", text)]}));
            write_y(
                &mut y.transact_mut(),
                &f,
                &doc.unwrap_or_else(|e| panic!("{e}")),
            );
            let (sv, before) = (
                y.transact().state_vector(),
                y.transact()
                    .encode_state_as_update_v1(&StateVector::default()),
            );
            let want = text.replacen(find, with, 1);
            let ops = match by {
                "replace_text" => {
                    json!([{"op": "replace_text", "block_id": "astralp01x", "find": find, "replace": with}])
                }
                _ => json!([{"op": "replace", "block_id": "astralp01x", "markdown": want}]),
            };
            let ops: Vec<BlockOp> = serde_json::from_value(ops).unwrap_or_else(|e| panic!("{e}"));
            let applied = apply_ops(&mut y.transact_mut(), &f, &ops);
            applied.unwrap_or_else(|e| panic!("{text} {by}: {e}"));
            let stored = f.get_string(&y.transact());
            assert!(
                stored.contains(want.as_str()) && !stored.contains('\u{fffd}'),
                "{text} {by} utf16={utf16}: {stored}"
            );
            let peer = YDoc::with_options(Options {
                offset_kind: OffsetKind::Utf16,
                ..Options::default()
            });
            let pf = peer.get_or_insert_xml_fragment(FRAGMENT);
            let delta = y.transact().encode_state_as_update_v1(&sv);
            for u in [&before, &delta] {
                let u = Update::decode_v1(u).unwrap_or_else(|e| panic!("{e}"));
                peer.transact_mut()
                    .apply_update(u)
                    .unwrap_or_else(|e| panic!("{e}"));
            }
            let (mine, theirs) = (read_y(&y.transact(), &f), read_y(&peer.transact(), &pf));
            assert_eq!(
                theirs, mine,
                "{text} {by} utf16={utf16}: the peer reads otherwise"
            );
        }
    }
}
