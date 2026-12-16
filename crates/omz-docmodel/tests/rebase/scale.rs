//! The cost bound: a 60 000-block page with a hundred edits on each side rebases in bounded CPU time.
use crate::cpu_time::Clock;
use omz_docmodel::{Node, rebase_onto, repair};
use serde_json::{Map, Value, json};
use std::time::Duration;

const BLOCKS: usize = 60_000;

fn para(i: usize, text: &str) -> Node {
    let mut attrs = Map::new();
    attrs.insert("blockId".into(), json!(format!("blk{i:07}")));
    Node::element("paragraph", attrs, vec![Node::text(text, Vec::new())])
}

fn list(i: usize) -> Node {
    let item = |k: usize| {
        let mut attrs = Map::new();
        attrs.insert("blockId".into(), json!(format!("itm{i:07}{k}")));
        Node::element(
            "listItem",
            attrs,
            vec![para(i * 10 + k + 1_000_000_000, "item")],
        )
    };
    let mut attrs = Map::new();
    attrs.insert("blockId".into(), Value::String(format!("blk{i:07}")));
    Node::element("bulletList", attrs, vec![item(0), item(1)])
}

fn page() -> Node {
    let blocks = (0..BLOCKS)
        .map(|i| {
            if i % 50 == 7 {
                list(i)
            } else {
                para(i, "some words of text")
            }
        })
        .collect();
    Node::element("doc", Map::new(), blocks)
}

/// Every 600th paragraph from `from` gets `text`; every 997th block from `from + 1` is deleted, except the blocks
/// either side edits. Returns the page and how many blocks went.
fn edit(base: &Node, from: usize, text: &str) -> (Node, usize) {
    let mut n = base.clone();
    for i in (from..BLOCKS).step_by(600).filter(|i| i % 50 != 7) {
        n.content[i] = para(i, text);
    }
    let gone: Vec<usize> = (from + 1..BLOCKS)
        .step_by(997)
        .filter(|i| i % 600 != 3 && i % 600 != 5)
        .collect();
    for &i in gone.iter().rev() {
        n.content.remove(i);
    }
    (n, gone.len())
}

#[test]
fn sixty_thousand_blocks_rebase_in_bounded_cpu() {
    let base = repair(page());
    let (mine, dm) = edit(base.root(), 3, "agent");
    let (current, dc) = edit(base.root(), 5, "typist");
    let (mine, current) = (repair(mine), repair(current));
    let clock = Clock::start();
    let got = rebase_onto(&base, &mine, &current).unwrap_or_else(|e| panic!("{e}"));
    let took = clock.assert_within("rebase 60k blocks", Duration::from_secs(6));
    eprintln!("rebase of {BLOCKS} blocks: {took:?} CPU");
    let agent = got.find_block("blk0000603").map(Node::plain_text);
    let typist = got.find_block("blk0000605").map(Node::plain_text);
    assert_eq!(
        (agent.as_deref(), typist.as_deref()),
        (Some("agent"), Some("typist"))
    );
    assert!(got.find_block("blk0000004").is_none() && got.find_block("blk0000006").is_none());
    assert_eq!(got.blocks().len(), BLOCKS - dm - dc);
}
