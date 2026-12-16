// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The cut `repair` makes in a caller's tree (input nested past anything it reads), reported as `Damage.cut` so it
//! is never silent, and freed one node at a time (`Node`'s own drop recurses per level).
use super::repair_counted;
use crate::model::Node;
use crate::repair::NewIds;
use crate::validate::MAX_DEPTH;
use crate::yjs::{Damage, PageRead};
use std::collections::HashMap;
use std::slice;

/// Input nesting `repair` never reads: known nodes stop at `MAX_DEPTH`, unknown ones unwrap until `2 * MAX_DEPTH`.
const MAX_INPUT_DEPTH: usize = 2 * MAX_DEPTH + 1;

/// `repair` with what it changed or left out: `damage.cut` names the first input node nested past what `repair`
/// reads (never for a tree the crate's readers build), plus the attr and U+0000 counts. Aliases are empty.
pub fn repair_full(root: Node) -> PageRead {
    let (doc, fixes) = repair_counted(root, NewIds::Random);
    let mut damage = Damage::default();
    damage.add_fixes(fixes);
    PageRead {
        doc,
        aliases: HashMap::new(),
        damage,
    }
}

/// Cuts `root` below `MAX_INPUT_DEPTH`; the handle of the first node cut (its block id, else `<type>@<path>`).
pub(super) fn prune(root: &mut Node) -> Option<String> {
    let first = first_cut(root)?;
    let mut stack = vec![(root, 1)];
    let mut cut = Vec::new();
    while let Some((n, d)) = stack.pop() {
        if d >= MAX_INPUT_DEPTH {
            cut.append(&mut n.content);
            continue;
        }
        stack.extend(n.content.iter_mut().map(|c| (c, d + 1)));
    }
    while let Some(mut n) = cut.pop() {
        cut.append(&mut n.content);
    }
    Some(first)
}

/// The first node in document order below `MAX_INPUT_DEPTH`, found with a heap stack of (siblings, next index).
fn first_cut(root: &Node) -> Option<String> {
    let mut stack: Vec<(&[Node], usize)> = vec![(slice::from_ref(root), 0)];
    loop {
        let level = stack.len();
        let (kids, at) = stack.last_mut()?;
        let kids = *kids;
        let Some(n) = kids.get(*at) else {
            stack.pop();
            continue;
        };
        *at += 1;
        if level > MAX_INPUT_DEPTH {
            return Some(handle(n, &stack));
        }
        stack.push((&n.content, 0));
    }
}

/// The node's block id, else `<type>@<child indices from the root, joined by '.'>` (like `Damage.cut` on reads).
fn handle(n: &Node, stack: &[(&[Node], usize)]) -> String {
    if let Some(id) = n.block_id() {
        return id.to_string();
    }
    let path: Vec<String> = stack
        .iter()
        .skip(1)
        .map(|(_, at)| at.saturating_sub(1).to_string())
        .collect();
    format!("{}@{}", n.kind, path.join("."))
}
