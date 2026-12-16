// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Stale whole-page writes: the agent's block-level changes (base → mine) applied onto the current page, so a
//! save made while someone types elsewhere goes through. Rules: the crate README, "Stale whole-page writes".
mod build;
mod check;
mod fresh;
mod side;
mod tree;
mod unread;

use crate::ids::IdFiller;
use crate::model::Doc;
use crate::schema::schema;
use crate::yjs::PageRead;
use check::{Check, Conflicts};
use serde::Serialize;
use side::Side;
use std::collections::HashSet;
use std::error;
use std::fmt;
use std::mem;
use tree::Tree;

/// Why a stale write cannot be applied; nothing is written.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RebaseConflict {
    pub conflicts: Vec<BlockConflict>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct BlockConflict {
    pub block_id: String,
    pub kind: ConflictKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    /// Both sides changed the block (text, attrs, a retyped container, or both moved it).
    BothChanged,
    /// The agent changed or moved a block current deleted.
    ChangedDeleted,
    /// The agent deleted a block current changed (anywhere inside it).
    DeletedChanged,
    /// The agent added or moved a block next to neighbours, or into a parent, current no longer has there.
    AnchorGone,
}

/// Ids named in `Display` and `hint` before "and N more".
const NAMED: usize = 8;

impl RebaseConflict {
    pub fn block_ids(&self) -> Vec<&str> {
        self.conflicts.iter().map(|c| c.block_id.as_str()).collect()
    }

    pub fn hint(&self) -> String {
        format!(
            "the page changed since you read it: re-read the page and redo your change to {}, or change just those \
             blocks with block ops (apply_doc_ops)",
            self.named()
        )
    }

    fn named(&self) -> String {
        let ids = self.block_ids();
        let shown = ids
            .iter()
            .take(NAMED)
            .copied()
            .collect::<Vec<_>>()
            .join(", ");
        match ids.len().saturating_sub(NAMED) {
            0 => shown,
            more => format!("{shown} and {more} more"),
        }
    }
}

impl fmt::Display for RebaseConflict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "the page changed since it was read: {} conflicting block(s): {}",
            self.conflicts.len(),
            self.named()
        )
    }
}

impl error::Error for RebaseConflict {}

/// The current page with exactly the agent's block-level changes (`mine` against `base`), or every conflicting
/// block. `base == current` gives `mine` itself.
pub fn rebase_onto(base: &Doc, mine: &Doc, current: &Doc) -> Result<Doc, RebaseConflict> {
    rebase(base, mine, current, &[])
}

/// `rebase_onto` with the reads' damage: an agent change to a block that holds unread content in current but did
/// not in the base is `BothChanged`. The server calls this one (base = `read_full` at `base_rev`).
pub fn rebase_read(base: &PageRead, mine: &Doc, current: &PageRead) -> Result<Doc, RebaseConflict> {
    let fresh = unread::new_holders(&base.damage, &current.damage);
    rebase(&base.doc, mine, &current.doc, &fresh)
}

fn rebase(
    base: &Doc,
    mine: &Doc,
    current: &Doc,
    holders: &[String],
) -> Result<Doc, RebaseConflict> {
    let b = Tree::new(base.root());
    let ct = Tree::new(current.root());
    let mine = fresh::fresh_ids(&b, mine, &ct);
    let m = Side::new(Tree::new(mine.root()), &b);
    let c = Side::new(ct, &b);
    let mut out = Conflicts::default();
    Check::new(&b, &m, &c).run(&mut out);
    unread::check(&b, &m, holders, &mut out);
    let mut build = build::Build {
        m: &m,
        c: &c,
        seen: HashSet::new(),
        out: &mut out,
    };
    let mut root = build.root();
    let seen = mem::take(&mut build.seen);
    if out.is_empty() {
        missing(&m, &c, &seen, &mut out);
    }
    if !out.is_empty() {
        return Err(RebaseConflict {
            conflicts: out.list,
        });
    }
    IdFiller::default().fill(schema(), &mut root);
    Ok(super::markdown::fit(Doc(root)))
}

/// Nodes both sides keep that no parent chain reached (the agent moved a block into one current moved into it):
/// named by the agent's moves among them, else all.
fn missing(m: &Side<'_>, c: &Side<'_>, seen: &HashSet<&str>, out: &mut Conflicts) {
    let kept =
        (1..c.t.nodes.len()).filter(|&i| c.base_of(i).is_none() || m.t.id(c.t.id_of(i)).is_some());
    let new = (1..m.t.nodes.len())
        .filter(|&i| m.base_of(i).is_none())
        .map(|i| m.t.id_of(i));
    let lost: Vec<&str> = kept
        .map(|i| c.t.id_of(i))
        .chain(new)
        .filter(|id| !seen.contains(id))
        .collect();
    let placed = |id: &&str| m.t.id(id).is_some_and(|i| !m.stays(i));
    let named: Vec<&str> = lost.iter().copied().filter(placed).collect();
    for id in if named.is_empty() { lost } else { named } {
        out.add(id, ConflictKind::BothChanged);
    }
}
