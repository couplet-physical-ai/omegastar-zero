// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The overseer's pinned rules, one named test each (unread content: `unread.rs`).
use super::edits::{Op, new_child};
use super::hand::{conflicts, del, doc, ed, ins, li, mv, ok, p, text, ul};
use omz_docmodel::{
    BlockConflict, ConflictKind, MarkdownOpts, RebaseConflict, from_markdown_onto, rebase_onto,
    to_markdown_with,
};
use serde_json::json;

fn attr(id: &str, key: &str, value: serde_json::Value) -> Op {
    Op::Attr {
        id: id.into(),
        key: key.into(),
        value,
    }
}

/// Pinned 1: the typist's inserts stay, its deletes of blocks the agent left alone stay deleted, and its moves of
/// such blocks keep current's position.
#[test]
fn what_only_the_typist_did_survives() {
    let base = doc(json!([
        p("aaaaaa01", "1"),
        p("aaaaaa02", "2"),
        p("aaaaaa03", "3"),
        p("aaaaaa04", "4"),
        ul("listaaa1", vec![li("itemaaa1", "a")])
    ]));
    let typed = [
        ins(None, Some("aaaaaa01"), "typistnew"),
        del("aaaaaa02"),
        mv("aaaaaa03", Some("itemaaa1"), Some("itemaaa1p")),
    ];
    let current = ed(&base, &typed);
    let mine = ed(&base, &[text("aaaaaa04", "4 by agent")]);
    let got = ok(&base, &mine, &current);
    assert_eq!(got, ed(&current, &[text("aaaaaa04", "4 by agent")]));
    assert!(got.find_block("typistnew").is_some() && got.find_block("aaaaaa02").is_none());
    let item = got.find_block("itemaaa1").unwrap_or_else(|| panic!("item"));
    assert_eq!(
        item.content.get(1).and_then(|n| n.block_id()),
        Some("aaaaaa03"),
        "moved by the typist, kept there"
    );
}

/// Pinned 3: base == current gives exactly what the server writes today (JSON: mine; markdown: the merge).
#[test]
fn base_equal_to_current_is_the_two_way_result() {
    let base = doc(json!([
        p("aaaaaa01", "one"),
        ul("listaaa1", vec![li("itemaaa1", "a"), li("itemaaa2", "b")])
    ]));
    let mine = ed(
        &base,
        &[
            text("itemaaa2p", "b2"),
            del("aaaaaa01"),
            ins(None, None, "agentnew1"),
        ],
    );
    assert_eq!(rebase_onto(&base, &mine, &base), Ok(mine));
    let md = to_markdown_with(
        &base,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    );
    let merged = from_markdown_onto(
        &base,
        &format!(
            "{}\n\nA new closing paragraph.\n",
            md.replacen("one", "uno", 1)
        ),
    );
    assert_eq!(rebase_onto(&base, &merged, &base), Ok(merged));
}

/// Pinned 4: attribute-only changes are changes to their block; a conflict needs both sides on the same block.
#[test]
fn attribute_only_changes_count() {
    let task = json!({"type": "taskList", "attrs": {"blockId": "tasklst1"}, "content": [
        {"type": "taskItem", "attrs": {"blockId": "taskitm1", "checked": false}, "content": [p("taskpar1", "do it")]}]});
    let panel = json!({"type": "panel", "attrs": {"blockId": "panelaa1", "kind": "info"}, "content": [p("panelpa1", "x")]});
    let head = json!({"type": "heading", "attrs": {"blockId": "headaaa1", "level": 1}, "content": [{"type": "text", "text": "H"}]});
    let base = doc(json!([head, task, panel]));
    let mine = ed(
        &base,
        &[
            attr("headaaa1", "level", json!(2)),
            attr("taskitm1", "checked", json!(true)),
            attr("panelaa1", "kind", json!("warning")),
        ],
    );
    let current = ed(
        &base,
        &[text("taskpar1", "do it now"), text("panelpa1", "x typed")],
    );
    let got = ok(&base, &mine, &current);
    assert_eq!(
        got,
        ed(
            &current,
            &[
                attr("headaaa1", "level", json!(2)),
                attr("taskitm1", "checked", json!(true)),
                attr("panelaa1", "kind", json!("warning"))
            ]
        )
    );
    let typed_head = ed(&base, &[text("headaaa1", "H typed")]);
    assert_eq!(
        conflicts(&base, &mine, &typed_head),
        [("headaaa1".into(), ConflictKind::BothChanged)]
    );
    let other_kind = ed(&base, &[attr("panelaa1", "kind", json!("error"))]);
    assert_eq!(
        conflicts(&base, &mine, &other_kind),
        [("panelaa1".into(), ConflictKind::BothChanged)]
    );
    let typist_level = ed(&base, &[attr("headaaa1", "level", json!(3))]);
    let elsewhere = ed(&base, &[text("panelpa1", "agent")]);
    assert_eq!(
        ok(&base, &elsewhere, &typist_level),
        ed(&typist_level, &[text("panelpa1", "agent")])
    );
}

/// Pinned 5: the hint says what to do next; the wire shape is stable.
#[test]
fn conflict_hint_and_wire_shape() {
    let e = RebaseConflict {
        conflicts: vec![BlockConflict {
            block_id: "aaaaaa01".into(),
            kind: ConflictKind::AnchorGone,
        }],
    };
    let hint = e.hint();
    for want in [
        "re-read the page",
        "redo your change",
        "aaaaaa01",
        "apply_doc_ops",
    ] {
        assert!(hint.contains(want), "{hint}");
    }
    assert!(e.to_string().contains("aaaaaa01"));
    assert_eq!(e.block_ids(), ["aaaaaa01"]);
    let wire = serde_json::to_value(&e).unwrap_or_default();
    assert_eq!(
        wire,
        json!({"conflicts": [{"block_id": "aaaaaa01", "kind": "anchor_gone"}]})
    );
    let many = RebaseConflict {
        conflicts: (0..20)
            .map(|i| BlockConflict {
                block_id: format!("block{i:04}"),
                kind: ConflictKind::BothChanged,
            })
            .collect(),
    };
    assert!(many.hint().contains("and 12 more"));
}

#[test]
fn deletions_against_changes() {
    let base = doc(json!([
        p("aaaaaa01", "1"),
        ul("listaaa1", vec![li("itemaaa1", "a"), li("itemaaa2", "b")])
    ]));
    let typed_in_list = ed(&base, &[text("itemaaa2p", "b typed")]);
    let agent_drops_list = ed(&base, &[del("listaaa1")]);
    assert_eq!(
        conflicts(&base, &agent_drops_list, &typed_in_list),
        [("listaaa1".into(), ConflictKind::DeletedChanged)]
    );
    let added_item = ed(
        &base,
        &[Op::Insert {
            parent: Some("listaaa1".into()),
            after: None,
            node: new_child("bulletList", "typistitm", "t"),
        }],
    );
    assert_eq!(
        conflicts(&base, &agent_drops_list, &added_item),
        [("listaaa1".into(), ConflictKind::DeletedChanged)]
    );
    let agent_edits = ed(&base, &[text("itemaaa1p", "a by agent")]);
    let typist_drops_list = ed(&base, &[del("listaaa1")]);
    assert_eq!(
        conflicts(&base, &agent_edits, &typist_drops_list),
        [("itemaaa1p".into(), ConflictKind::ChangedDeleted)]
    );
    let untouched = ed(&base, &[text("aaaaaa01", "agent")]);
    assert_eq!(
        ok(&base, &agent_drops_list, &untouched),
        ed(&untouched, &[del("listaaa1")])
    );
}
