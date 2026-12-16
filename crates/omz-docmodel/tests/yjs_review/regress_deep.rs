//! Review-1 repros for deep pages (finding 2: content at or below the depth limit is kept by every write;
//! finding 14: `read_y` and `repair` always return documents `validate` accepts).
use super::regress::{op, tags};
use omz_docmodel::{FRAGMENT, MAX_DEPTH, Node, read_full, read_y, repair, validate, write_y};
use serde_json::{Value, json};
use yrs::types::xml::XmlFragment;
use yrs::{
    Doc as YDoc, GetString, ReadTxn, Transact, Xml, XmlElementPrelim, XmlElementRef,
    XmlFragmentRef, XmlTextPrelim,
};

fn ypara<F: XmlFragment>(txn: &mut yrs::TransactionMut<'_>, parent: &F, id: &str, text: &str) {
    let p = parent.push_back(txn, XmlElementPrelim::empty("paragraph"));
    p.insert_attribute(txn, "blockId", id);
    p.push_back(txn, XmlTextPrelim::new(text));
}

fn push<F: XmlFragment>(
    txn: &mut yrs::TransactionMut<'_>,
    parent: &F,
    tag: &str,
    id: String,
) -> XmlElementRef {
    let el = parent.push_back(txn, XmlElementPrelim::empty(tag));
    el.insert_attribute(txn, "blockId", id);
    el
}

/// "top" paragraph, then `levels` nested bullet lists; the deepest item reads "deep text".
fn nested_lists(levels: usize) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut t = y.transact_mut();
        ypara(&mut t, &f, "toppara001", "top");
        let mut list = push(&mut t, &f, "bulletList", "list000000".into());
        for i in 0..levels {
            let item = push(&mut t, &list, "listItem", format!("item{i:06}"));
            let text = if i + 1 == levels {
                "deep text".to_string()
            } else {
                format!("level {i}")
            };
            ypara(&mut t, &item, &format!("para{i:06}"), &text);
            if i + 1 < levels {
                list = push(&mut t, &item, "bulletList", format!("list{:06}", i + 1));
            }
        }
    }
    (y, f)
}

/// "top" paragraph, then `levels` nested blockquotes around a "deep text" paragraph.
fn nested_quotes(levels: usize) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut t = y.transact_mut();
        ypara(&mut t, &f, "toppara001", "top");
        let mut q = push(&mut t, &f, "blockquote", "quote00000".into());
        for i in 1..levels {
            q = push(&mut t, &q, "blockquote", format!("quote{i:05}"));
        }
        ypara(&mut t, &q, "deeppara01", "deep text");
    }
    (y, f)
}

fn edit_top_keeps_everything(y: &YDoc, f: &XmlFragmentRef) {
    let before = (f.get_string(&y.transact()), tags(y, f).len());
    op(
        y,
        f,
        json!([{"op": "replace_text", "block_id": "toppara001", "find": "top", "replace": "TOP"}]),
    )
    .unwrap_or_else(|e| panic!("{e}"));
    let after = (f.get_string(&y.transact()), tags(y, f).len());
    assert_eq!(
        after.0.replacen("TOP", "top", 1),
        before.0,
        "an op elsewhere changed deep content"
    );
    assert_eq!(after.1, before.1);
    let sv = y.transact().state_vector();
    let read = read_y(&y.transact(), f);
    write_y(&mut y.transact_mut(), f, &read);
    assert_eq!(
        y.transact().state_vector(),
        sv,
        "writing the read back changes nothing"
    );
}

#[test]
fn r3_ops_elsewhere_keep_nested_lists_below_the_limit() {
    for levels in [20, 23, 24, 25, 30] {
        let (y, f) = nested_lists(levels);
        assert!(
            validate(read_y(&y.transact(), &f).to_json()).is_ok(),
            "r1: read_y of {levels} lists validates"
        );
        edit_top_keeps_everything(&y, &f);
    }
}

#[test]
fn r17_ops_elsewhere_keep_quotes_below_the_limit() {
    for levels in [45, 46, 47, 48, 50, 60] {
        let (y, f) = nested_quotes(levels);
        let read = read_full(&y.transact(), &f);
        assert!(
            validate(read.doc.to_json()).is_ok(),
            "{levels}: {:?}",
            validate(read.doc.to_json()).err()
        );
        assert_eq!(
            read.damage.unreadable.is_empty(),
            levels < MAX_DEPTH - 2,
            "{levels}: too deep is reported"
        );
        edit_top_keeps_everything(&y, &f);
    }
}

#[test]
fn r3b_write_of_the_read_keeps_deep_content() {
    let (y, f) = nested_lists(30);
    let before = f.get_string(&y.transact());
    let d = read_y(&y.transact(), &f);
    write_y(&mut y.transact_mut(), &f, &d);
    assert_eq!(f.get_string(&y.transact()), before);
}

#[test]
fn an_edit_at_the_deepest_readable_level_keeps_what_is_below() {
    let (y, f) = nested_lists(30);
    let read = read_y(&y.transact(), &f);
    let deepest = (0..30)
        .rev()
        .map(|i| format!("para{i:06}"))
        .find(|id| read.find_block(id).is_some());
    let id = deepest.unwrap_or_else(|| panic!("no readable paragraph"));
    let before = f.get_string(&y.transact());
    op(
        &y,
        &f,
        json!([{"op": "replace_text", "block_id": id, "find": "level", "replace": "LEVEL"}]),
    )
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(
        f.get_string(&y.transact()).replacen("LEVEL", "level", 1),
        before
    );
}

#[test]
fn r2_repair_of_deep_trees_validates() {
    for (levels, kind) in [
        (60, "blockquote"),
        (47, "blockquote"),
        (46, "panel"),
        (60, "bulletList"),
    ] {
        let mut node = json!({"type": "paragraph", "content": [{"type": "text", "text": "deep"}]});
        for _ in 0..levels {
            node = if kind == "bulletList" {
                json!({"type": "bulletList", "content": [{"type": "listItem", "content": [node]}]})
            } else {
                json!({"type": kind, "content": [node]})
            };
        }
        let cols = json!({"type": "columns", "content": [{"type": "column", "content": [node]}]});
        for root in [
            json!({"type": "doc", "content": [node]}),
            json!({"type": "doc", "content": [cols]}),
        ] {
            let n: Node = serde_json::from_value(root).unwrap_or_else(|e| panic!("{e}"));
            let d = repair(n);
            assert!(
                validate(d.to_json()).is_ok(),
                "{levels} {kind}: {:?}",
                validate(d.to_json()).err()
            );
        }
    }
}

/// Deep states for the y-tiptap check: an edit next to and inside deep nesting.
pub(crate) fn interop_states() -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for levels in [22, 30] {
        let (y, f) = nested_lists(levels);
        let _outcome = op(
            &y,
            &f,
            json!([{"op": "replace_text", "block_id": "para000010", "find": "level", "replace": "L"}]),
        );
        out.push((
            format!("deep_lists_{levels}"),
            super::kept_case(&y, &f, levels <= 22),
        ));
    }
    for levels in [45, 50] {
        let (y, f) = nested_quotes(levels);
        let _outcome = op(
            &y,
            &f,
            json!([{"op": "replace_text", "block_id": "toppara001", "find": "top", "replace": "TOP"}]),
        );
        out.push((
            format!("deep_quotes_{levels}"),
            super::kept_case(&y, &f, levels <= 45),
        ));
    }
    out
}
