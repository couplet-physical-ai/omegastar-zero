//! `rebase_read`: a block that holds content current cannot read (unknown or lossy inline, unknown or unreadable
//! blocks, the budget cut) and did not in the base is the typist's too; an agent change to it is `BothChanged`.
use super::ConflictKind;
use super::check::Conflicts;
use super::side::Side;
use super::tree::Tree;
use crate::yjs::Damage;
use std::collections::HashSet;

/// Every block the read names as holding unread content: lossy inline content, unknown elements, unreadable
/// blocks and the budget cut (`Damage.holders`).
fn holders(d: &Damage) -> HashSet<&str> {
    let lossy = d.lossy.keys().map(String::as_str);
    let unknown = d.unknown.iter().filter_map(|u| u.in_block.as_deref());
    lossy
        .chain(unknown)
        .chain(d.holders.values().map(String::as_str))
        .collect()
}

/// Holders in current that were not holders in the base.
pub(super) fn new_holders(base: &Damage, current: &Damage) -> Vec<String> {
    let before = holders(base);
    holders(current)
        .into_iter()
        .filter(|h| !before.contains(h))
        .map(String::from)
        .collect()
}

/// A holder inside a leaf (a table cell paragraph) is changed through that leaf, and named by it.
pub(super) fn check(b: &Tree<'_>, m: &Side<'_>, fresh: &[String], out: &mut Conflicts) {
    for h in fresh {
        let Some(bi) = b.id(h).or_else(|| b.inner(h)) else {
            continue;
        };
        if changed_by_agent(b, m, bi) {
            out.add(b.id_of(bi), ConflictKind::BothChanged);
        }
    }
}

/// Deleted, moved, own content or child list changed.
fn changed_by_agent(b: &Tree<'_>, m: &Side<'_>, bi: usize) -> bool {
    let Some(mi) = m.t.id(b.id_of(bi)) else {
        return true;
    };
    m.own_at(mi) || m.moved_at(mi) || !m.t.kid_ids(mi).eq(b.kid_ids(bi))
}
