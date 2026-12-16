//! Moves, ids and structure: agent moves anchor like inserts and carry the typist's text; new ids never clash.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use super::edits::Op;
use super::hand::{conflicts, doc, ed, ins, li, mv, ok, p, text, ul};
use omz_docmodel::ConflictKind;
use serde_json::json;

fn quote(id: &str, kids: Vec<serde_json::Value>) -> serde_json::Value {
    json!({"type": "blockquote", "attrs": {"blockId": id}, "content": kids})
}

/// A swap of two neighbours is ambiguous (either moved); moving to the end is not.
#[test]
fn agent_moves_anchor_like_inserts_and_keep_typed_text() {
    let base = doc(json!([
        p("aaaaaa01", "1"),
        p("aaaaaa02", "2"),
        p("aaaaaa03", "3"),
        quote("quoteaa1", vec![p("aaaaaa04", "4")])
    ]));
    let moves = [
        mv("aaaaaa01", None, Some("quoteaa1")),
        mv("aaaaaa02", Some("quoteaa1"), Some("aaaaaa04")),
    ];
    let mine = ed(&base, &moves);
    let typed = [
        text("aaaaaa01", "1 typed"),
        text("aaaaaa02", "2 typed"),
        ins(None, Some("quoteaa1"), "typistnew"),
    ];
    let current = ed(&base, &typed);
    let got = ok(&base, &mine, &current);
    let want = ed(&current, &moves);
    assert_eq!(
        got, want,
        "moved where the agent put them, with the typist's text"
    );
    let gone = ed(
        &base,
        &[Op::Delete {
            id: "aaaaaa01".into(),
        }],
    );
    assert_eq!(
        conflicts(&base, &mine, &gone),
        [("aaaaaa01".into(), ConflictKind::ChangedDeleted)]
    );
}

#[test]
fn moves_by_both_and_move_cycles_conflict() {
    let base = doc(json!([
        p("aaaaaa01", "1"),
        quote("quoteaa1", vec![p("aaaaaa04", "4")]),
        quote("quoteaa2", vec![p("aaaaaa05", "5")])
    ]));
    let mine = ed(&base, &[mv("aaaaaa01", Some("quoteaa1"), None)]);
    let current = ed(&base, &[mv("aaaaaa01", Some("quoteaa2"), None)]);
    assert_eq!(
        conflicts(&base, &mine, &current),
        [("aaaaaa01".into(), ConflictKind::BothChanged)]
    );
    let same = ed(&base, &[mv("aaaaaa01", Some("quoteaa1"), None)]);
    assert_eq!(ok(&base, &mine, &same), same);
    let a_into_b = ed(&base, &[mv("quoteaa1", Some("quoteaa2"), Some("aaaaaa05"))]);
    let b_into_a = ed(&base, &[mv("quoteaa2", Some("quoteaa1"), Some("aaaaaa04"))]);
    assert_eq!(
        conflicts(&base, &a_into_b, &b_into_a),
        [("quoteaa1".into(), ConflictKind::BothChanged)]
    );
}

#[test]
fn a_new_block_never_takes_an_id_current_holds() {
    let base = doc(json!([p("aaaaaa01", "1"), p("aaaaaa02", "2")]));
    let mine = ed(&base, &[ins(None, Some("aaaaaa01"), "samenewid")]);
    let current = ed(&base, &[ins(None, Some("aaaaaa02"), "samenewid")]);
    let got = ok(&base, &mine, &current);
    let ids: Vec<&str> = got.blocks().iter().filter_map(|b| b.block_id()).collect();
    assert_eq!(ids.len(), 4);
    assert_eq!(
        ids.get(3),
        Some(&"samenewid"),
        "current's block keeps the id"
    );
    assert!(
        ids.get(1).is_some_and(|id| *id != "samenewid"),
        "the agent's block got a fresh id: {ids:?}"
    );
}

#[test]
fn retyped_container_conflicts_only_when_the_other_side_changed_inside() {
    let base = doc(json!([
        ul("listaaa1", vec![li("itemaaa1", "a")]),
        p("aaaaaa01", "x")
    ]));
    let mut ordered = ed(&base, &[]).into_node();
    ordered.content[0].kind = "orderedList".into();
    let mine = omz_docmodel::repair(ordered);
    assert_eq!(mine.blocks()[0].kind, "orderedList");
    let elsewhere = ed(&base, &[text("aaaaaa01", "typed")]);
    assert_eq!(ok(&base, &mine, &elsewhere).blocks()[0].kind, "orderedList");
    let inside = ed(&base, &[text("itemaaa1p", "typed")]);
    assert_eq!(
        conflicts(&base, &mine, &inside),
        [("listaaa1".into(), ConflictKind::BothChanged)]
    );
}
