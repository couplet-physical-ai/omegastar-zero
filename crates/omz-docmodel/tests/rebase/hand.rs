//! Hand cases: one rule each, on small pages.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::edits::{Op, edited, new_child, para};
use super::ydoc::Page;
use omz_docmodel::{
    ConflictKind, Doc, MarkdownOpts, from_markdown_onto, rebase_onto, to_markdown_with, validate,
};
use serde_json::{Value, json};

pub(crate) fn doc(blocks: Value) -> Doc {
    validate(json!({"type": "doc", "content": blocks})).unwrap_or_else(|e| panic!("{e}"))
}

pub(crate) fn p(id: &str, t: &str) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": [{"type": "text", "text": t}]})
}

pub(crate) fn li(id: &str, t: &str) -> Value {
    json!({"type": "listItem", "attrs": {"blockId": id}, "content": [p(&format!("{id}p"), t)]})
}

pub(crate) fn ul(id: &str, items: Vec<Value>) -> Value {
    json!({"type": "bulletList", "attrs": {"blockId": id}, "content": items})
}

pub(crate) fn ed(d: &Doc, ops: &[Op]) -> Doc {
    edited(d, ops).unwrap_or_else(|e| panic!("{e}"))
}

pub(crate) fn text(id: &str, t: &str) -> Op {
    Op::Text {
        id: id.into(),
        text: t.into(),
    }
}

pub(crate) fn del(id: &str) -> Op {
    Op::Delete { id: id.into() }
}

pub(crate) fn ins(parent: Option<&str>, after: Option<&str>, id: &str) -> Op {
    Op::Insert {
        parent: parent.map(String::from),
        after: after.map(String::from),
        node: para(id, "new"),
    }
}

pub(crate) fn mv(id: &str, parent: Option<&str>, after: Option<&str>) -> Op {
    Op::Move {
        id: id.into(),
        parent: parent.map(String::from),
        after: after.map(String::from),
    }
}

/// The conflicts of a rebase that must fail, as (id, kind).
pub(crate) fn conflicts(base: &Doc, mine: &Doc, current: &Doc) -> Vec<(String, ConflictKind)> {
    match rebase_onto(base, mine, current) {
        Ok(d) => panic!("expected a conflict, got {}", d.to_json()),
        Err(e) => e
            .conflicts
            .into_iter()
            .map(|c| (c.block_id, c.kind))
            .collect(),
    }
}

pub(crate) fn ok(base: &Doc, mine: &Doc, current: &Doc) -> Doc {
    rebase_onto(base, mine, current).unwrap_or_else(|e| panic!("{e}: {e:?}"))
}

fn three() -> Doc {
    doc(json!([
        p("aaaaaa01", "one"),
        p("aaaaaa02", "two"),
        p("aaaaaa03", "three")
    ]))
}

#[test]
fn typist_edit_elsewhere_is_kept_with_the_agents_change() {
    let base = three();
    let page = Page::load(&ed(&base, &[text("aaaaaa03", "three, typed")]));
    let current = page.read();
    let before = page.items();
    let got = ok(
        &base,
        &ed(&base, &[text("aaaaaa01", "one, by the agent")]),
        &current,
    );
    assert_eq!(got, ed(&current, &[text("aaaaaa01", "one, by the agent")]));
    page.write(&got);
    let after = page.items();
    assert_eq!(
        after.get("aaaaaa03"),
        before.get("aaaaaa03"),
        "the typist's paragraph keeps its Yjs items"
    );
    assert_eq!(after.get("aaaaaa02"), before.get("aaaaaa02"));
}

#[test]
fn same_block_changed_by_both_is_both_changed() {
    let base = three();
    let mine = ed(&base, &[text("aaaaaa02", "agent")]);
    let current = ed(&base, &[text("aaaaaa02", "typist")]);
    assert_eq!(
        conflicts(&base, &mine, &current),
        [("aaaaaa02".into(), ConflictKind::BothChanged)]
    );
    let same = ed(&base, &[text("aaaaaa02", "agent")]);
    assert_eq!(
        ok(&base, &mine, &same),
        same,
        "the same change on both sides is no conflict"
    );
}

#[test]
fn insert_next_to_blocks_the_typist_deleted() {
    let base = three();
    let mine = ed(&base, &[ins(None, Some("aaaaaa01"), "agentnew1")]);
    let one_gone = ed(&base, &[del("aaaaaa01")]);
    let got = ok(&base, &mine, &one_gone);
    let ids: Vec<_> = got.blocks().iter().filter_map(|b| b.block_id()).collect();
    assert_eq!(
        ids,
        ["agentnew1", "aaaaaa02", "aaaaaa03"],
        "left anchor gone: before the right one"
    );
    let both_gone = ed(&base, &[del("aaaaaa01"), del("aaaaaa02")]);
    assert_eq!(
        conflicts(&base, &mine, &both_gone),
        [("agentnew1".into(), ConflictKind::AnchorGone)]
    );
    let list = doc(json!([
        ul("listaaa1", vec![li("itemaaa1", "a"), li("itemaaa2", "b")]),
        p("aaaaaa09", "x")
    ]));
    let into_item = ed(
        &list,
        &[ins(Some("itemaaa1"), Some("itemaaa1p"), "agentnew2")],
    );
    let item_gone = ed(&list, &[del("itemaaa1")]);
    assert_eq!(
        conflicts(&list, &into_item, &item_gone),
        [("agentnew2".into(), ConflictKind::AnchorGone)]
    );
}

#[test]
fn nested_list_item_edits_on_both_sides_merge() {
    let base = doc(json!([ul(
        "listaaa1",
        vec![li("itemaaa1", "a"), li("itemaaa2", "b")]
    )]));
    let mine = ed(&base, &[text("itemaaa1p", "a by agent")]);
    let add = Op::Insert {
        parent: Some("listaaa1".into()),
        after: Some("itemaaa2".into()),
        node: new_child("bulletList", "itemaaa3", "c"),
    };
    let current = ed(&base, &[text("itemaaa2p", "b by typist"), add]);
    let got = ok(&base, &mine, &current);
    assert_eq!(got, ed(&current, &[text("itemaaa1p", "a by agent")]));
}

#[test]
fn pipe_table_cells_are_one_block() {
    let cell = |kind: &str, id: &str, t: &str| json!({"type": kind, "content": [p(id, t)]});
    let head = json!({"type": "tableRow", "content": [cell("tableHeader", "headaaa1", "H1"), cell("tableHeader", "headaaa2", "H2")]});
    let row = json!({"type": "tableRow", "content": [cell("tableCell", "cellaaa1", "A"), cell("tableCell", "cellaaa2", "B")]});
    let base = doc(
        json!([{"type": "table", "attrs": {"blockId": "tableaa1"}, "content": [head, row]}, p("aaaaaa01", "x")]),
    );
    let md = to_markdown_with(
        &base,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    );
    assert!(md.contains("| A |"), "a pipe table: {md}");
    let mine = from_markdown_onto(&base, &md.replacen("| A |", "| A by agent |", 1));
    assert_eq!(
        mine.find_block("cellaaa1")
            .map(omz_docmodel::Node::plain_text),
        Some("A by agent".into()),
        "cell ids kept by position"
    );
    let current = ed(&base, &[text("cellaaa2", "B by typist")]);
    assert_eq!(
        conflicts(&base, &mine, &current),
        [("tableaa1".into(), ConflictKind::BothChanged)]
    );
}
