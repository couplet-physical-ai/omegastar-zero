// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Generated cases: a random page, a random agent edit set (mine) and a typist edit set (current). Disjoint sets
//! rebase to the model "current with the agent's edits"; overlapping ones fail naming exactly the overlap.
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
use super::editgen::{Gen, Side};
use super::edits::edited;
use super::inventory::{Block, Inventory};
use super::ydoc::Page;
use crate::docgen;
use std::collections::HashMap;

use omz_docmodel::{
    ConflictKind, Doc, MarkdownOpts, from_markdown_onto, rebase_onto, to_markdown_with,
};

pub(crate) struct Case {
    pub base: Doc,
    pub page: Page,
    pub g: Gen,
    pub agent: Side,
    pub typist: Side,
}

/// The base page read back from Yjs, with `n` edits per side kept clear of each other.
pub(crate) fn case(seed: u64, n: usize) -> Case {
    let page = Page::load(&docgen::doc(seed));
    let base = page.read();
    let (mut agent, mut typist) = (Side::new("agent"), Side::new("typist"));
    let mut g = Gen::new(Inventory::new(&base), seed.rotate_left(17) ^ 0x5bd1_e995);
    for _ in 0..n {
        let (t, a) = (typist.ops.len() + 1, agent.ops.len() + 1);
        g.side(&mut typist, &agent, t);
        g.side(&mut agent, &typist, a);
    }
    Case {
        base,
        page,
        g,
        agent,
        typist,
    }
}

/// Writes the typist's edits into the page and returns current as read back.
fn type_into(c: &Case) -> Result<Doc, String> {
    c.page.write(&edited(&c.base, &c.typist.ops)?);
    Ok(c.page.read())
}

/// Disjoint sets: two-way identity, the model result, untouched blocks keep their Yjs items, the write reads back.
pub(crate) fn disjoint(seed: u64) -> Result<Case, String> {
    let c = case(seed, 4);
    let mine = edited(&c.base, &c.agent.ops)?;
    if rebase_onto(&c.base, &mine, &c.base).as_ref() != Ok(&mine) {
        return Err(format!("base == current must give mine: {:?}", c.agent.ops));
    }
    let current = type_into(&c)?;
    let expected = edited(&current, &c.agent.ops)?;
    let got = rebase_onto(&c.base, &mine, &current)
        .map_err(|e| format!("{e:?}\nagent {:?}\ntypist {:?}", c.agent.ops, c.typist.ops))?;
    if got != expected {
        return Err(format!(
            "result != model\nagent {:?}\ntypist {:?}\ngot {}\nwant {}",
            c.agent.ops,
            c.typist.ops,
            got.to_json(),
            expected.to_json()
        ));
    }
    keeps_items(&c, &got)?;
    Ok(c)
}

fn keeps_items(c: &Case, got: &Doc) -> Result<(), String> {
    let before = c.page.items();
    c.page.write(got);
    let after = c.page.items();
    let touched = |id: &String| c.agent.touch.own.contains(id) || c.agent.touch.del.contains(id);
    for (id, item) in before.iter().filter(|(id, _)| !touched(id)) {
        if after.get(id) != Some(item) {
            return Err(format!(
                "untouched {id} lost its Yjs items\nagent {:?}",
                c.agent.ops
            ));
        }
    }
    if &c.page.read() != got {
        return Err("the written result does not read back".into());
    }
    Ok(())
}

/// One overlapping pair on `b`: the agent's edit, then the typist's, with the conflict it must give.
fn pair(c: &mut Case, b: &Block, k: usize) -> Option<ConflictKind> {
    let (g, a, t) = (&mut c.g, &mut c.agent, &mut c.typist);
    let done = match k {
        0 => g
            .text(a, t, b)
            .and_then(|()| g.text(t, &Side::without(a, &b.subtree), b)),
        1 => g
            .attr(a, t, b, 1)
            .and_then(|()| g.attr(t, &Side::without(a, &b.subtree), b, 2)),
        2 => g
            .text(a, t, b)
            .and_then(|()| g.delete(t, &Side::without(a, &b.subtree), b)),
        3 => g
            .delete(a, t, b)
            .and_then(|()| g.text(t, &Side::without(a, &b.subtree), b)),
        4 => g
            .relocate(a, t, b)
            .and_then(|()| g.delete(t, &Side::without(a, &b.subtree), b)),
        _ => g
            .delete(a, t, b)
            .and_then(|()| g.relocate(t, &Side::without(a, &b.subtree), b)),
    };
    done?;
    Some(match k {
        0 | 1 => ConflictKind::BothChanged,
        2 | 4 => ConflictKind::ChangedDeleted,
        _ => ConflictKind::DeletedChanged,
    })
}

/// A block neither side touched (nor anything inside it), for a pair; booleans and two-value enums excluded
/// from attr pairs (both sides would set the same value).
fn fresh_target(c: &mut Case, k: usize) -> Option<Block> {
    let (a, t) = (&c.agent, &c.typist);
    let free = |b: &&Block| !a.touch_any(&b.subtree) && !t.touch_any(&b.subtree);
    let ok = |b: &&Block| k != 1 || !matches!(b.kind.as_str(), "taskItem" | "decisionItem");
    let cands: Vec<Block> =
        c.g.inv
            .blocks
            .iter()
            .filter(free)
            .filter(ok)
            .cloned()
            .collect();
    let i = c.g.r.below(cands.len().max(1));
    cands.get(i).cloned()
}

/// Overlapping sets: the rebase fails and names exactly the overlapping blocks, each with its kind.
pub(crate) fn overlap(seed: u64) -> Result<Vec<(String, ConflictKind)>, String> {
    let mut c = case(seed, 3);
    let mut want: Vec<(String, ConflictKind)> = Vec::new();
    for _ in 0..12 {
        let k = c.g.r.below(6);
        let Some(b) = fresh_target(&mut c, k) else {
            break;
        };
        if let Some(kind) = pair(&mut c, &b, k) {
            want.push((b.id.clone(), kind));
        }
        if want.len() >= 2 {
            break;
        }
    }
    if want.is_empty() {
        return Ok(want);
    }
    let mine = edited(&c.base, &c.agent.ops)?;
    let current = type_into(&c)?;
    let got = match rebase_onto(&c.base, &mine, &current) {
        Ok(_) => {
            return Err(format!(
                "no conflict, want {want:?}\nagent {:?}\ntypist {:?}",
                c.agent.ops, c.typist.ops
            ));
        }
        Err(e) => e
            .conflicts
            .into_iter()
            .map(|x| (x.block_id, x.kind))
            .collect::<Vec<_>>(),
    };
    if sorted(&got) != sorted(&want) {
        return Err(format!(
            "conflicts {got:?} != {want:?}\nagent {:?}\ntypist {:?}",
            c.agent.ops, c.typist.ops
        ));
    }
    Ok(want)
}

fn sorted(v: &[(String, ConflictKind)]) -> Vec<String> {
    let mut out: Vec<String> = v.iter().map(|(id, k)| format!("{id} {k:?}")).collect();
    out.sort();
    out
}

fn op_kind(op: &super::edits::Op) -> &'static str {
    use super::edits::Op;
    match op {
        Op::Text { .. } => "text",
        Op::Attr { .. } => "attr",
        Op::Delete { .. } => "delete",
        Op::Insert { .. } => "insert",
        Op::Move { .. } => "move",
    }
}

/// The generator reaches every edit kind on both sides and every overlap kind (else the properties prove little).
pub(crate) fn coverage(seeds: u64) -> Result<(), String> {
    let mut seen: HashMap<String, usize> = HashMap::default();
    for seed in 0..seeds {
        let c = case(seed, 4);
        for (side, ops) in [("agent", &c.agent.ops), ("typist", &c.typist.ops)] {
            for op in ops {
                *seen.entry(format!("{side} {}", op_kind(op))).or_default() += 1;
            }
        }
        for (_, k) in overlap(seed)? {
            *seen.entry(format!("{k:?}")).or_default() += 1;
        }
    }
    let sides = ["agent", "typist"]
        .iter()
        .flat_map(|s| ["text", "attr", "delete", "insert", "move"].map(|k| format!("{s} {k}")));
    let kinds = ["BothChanged", "ChangedDeleted", "DeletedChanged"].map(String::from);
    let missing: Vec<String> = sides
        .chain(kinds)
        .filter(|k| seen.get(k).copied().unwrap_or(0) < 3)
        .collect();
    eprintln!("generator coverage over {seeds} seeds: {seen:?}");
    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "rarely or never generated: {missing:?} in {seen:?}"
        ))
    }
}

/// The markdown path on a typed page: mine is the agent's markdown merged onto the base; the rebase succeeds,
/// keeps every block the typist changed as current has it and every block the agent changed as mine has it.
pub(crate) fn markdown_onto_typed(seed: u64) -> Result<(), String> {
    let c = case(seed, 4);
    let md = to_markdown_with(
        &edited(&c.base, &c.agent.ops)?,
        &MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        },
    );
    let mine = from_markdown_onto(&c.base, &md);
    let current = type_into(&c)?;
    let got = rebase_onto(&c.base, &mine, &current)
        .map_err(|e| format!("{e:?}\nagent {:?}\ntypist {:?}", c.agent.ops, c.typist.ops))?;
    let same = |id: &String, d: &Doc| own(got.find_block(id)) == own(d.find_block(id));
    let typist = c
        .typist
        .touch
        .own
        .iter()
        .filter(|id| !same(id, &current))
        .collect::<Vec<_>>();
    let agent = c
        .agent
        .touch
        .own
        .iter()
        .filter(|id| !same(id, &mine))
        .collect::<Vec<_>>();
    if typist.is_empty() && agent.is_empty() {
        return Ok(());
    }
    Err(format!(
        "lost typist {typist:?} / agent {agent:?}\nagent {:?}\ntypist {:?}",
        c.agent.ops, c.typist.ops
    ))
}

/// What a side's edit of a block decides: kind and attrs of a container, all of anything else.
fn own(n: Option<&omz_docmodel::Node>) -> Option<omz_docmodel::Node> {
    let n = n?;
    let mut out = n.clone();
    if super::inventory::is_container(n) {
        out.content.clear();
    }
    Some(out)
}
