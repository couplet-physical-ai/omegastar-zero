// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A container's Yjs children as the writer sees them: each normalized alone at its absolute depth, then the
//! parent's content fitted once over all of them (never child by child); what the read left out is never touched.
use super::budget::Budget;
use super::damage::is_unreadable_block;
use super::read::{Owners, RawKid, Reader};
use crate::model::Node;
use crate::repair::{Fate, fit_tracked, normalize_node};
use yrs::ReadTxn;
use yrs::types::xml::{XmlFragment, XmlOut};

/// One Yjs child of a block container.
pub(super) struct Kid {
    pub y: XmlOut,
    pub old: Old,
    /// Where the read stood at the child's first child (spent when it has none to read).
    pub inner: Budget,
}

pub(super) enum Old {
    /// Not read (unknown, unreadable, too deep, or left out by the parent's fit): stays exactly where it is.
    Keep,
    /// Read as `Kids::read[at]`; `in_place` when it may be updated in place (its tag is the node's type).
    Read { at: usize, in_place: bool },
    /// Read, but into a shape the parent's fit made (wrapped): replaced by the new content around it.
    Reshaped,
}

/// A container's children, its content exactly as the reader reads it, and the budget after the read.
#[expect(
    clippy::struct_field_names,
    reason = "the children list of the container, named as the editor names it"
)]
pub(super) struct Kids {
    pub kids: Vec<Kid>,
    pub read: Vec<Node>,
    pub end: Budget,
}

impl Kids {
    /// The node child `k` reads as, when it is read as itself.
    pub(super) fn node(&self, k: usize) -> Option<&Node> {
        match self.kids.get(k).map(|kid| &kid.old) {
            Some(Old::Read { at, .. }) => self.read.get(*at),
            _ => None,
        }
    }

    /// True when child `k` may be updated in place.
    pub(super) fn in_place(&self, k: usize) -> bool {
        matches!(
            self.kids.get(k).map(|kid| &kid.old),
            Some(Old::Read { in_place: true, .. })
        )
    }

    /// True when some child is not read as itself (so the read content may hold fillers).
    pub(super) fn partial(&self) -> bool {
        self.kids.iter().any(|k| !matches!(k.old, Old::Read { .. }))
    }
}

/// Reads the Yjs children (at `depth`) of `parent`, a `parent_kind` element (or the page fragment), starting from
/// the budget `start` the page read had reached there.
pub(super) fn read_kids<T: ReadTxn, F: XmlFragment>(
    txn: &T,
    owners: &Owners,
    (parent, parent_kind): (&F, &str),
    depth: usize,
    start: Budget,
) -> Kids {
    let mut reader = Reader::new(txn, owners, start);
    let raw = reader.kids(parent, depth);
    let mut candidates: Vec<(Node, usize)> = Vec::new();
    let mut shells: Vec<(XmlOut, Option<String>, Budget)> = Vec::with_capacity(raw.len());
    for (i, (y, kid)) in raw.into_iter().enumerate() {
        let inner = if let RawKid::Element(_, b) = &kid {
            *b
        } else {
            Budget::spent()
        };
        let tag = element_tag(&y);
        shells.push((y, tag, inner));
        candidates.extend(normalized(kid, depth).into_iter().map(|n| (n, i)));
    }
    let (read, fates) = fit_tracked(parent_kind, candidates, shells.len(), depth);
    let kids = shells
        .into_iter()
        .zip(fates)
        .map(|((y, tag, inner), fate)| Kid {
            y,
            old: old_of(fate, &read, tag.as_deref()),
            inner,
        })
        .collect();
    Kids {
        kids,
        read,
        end: reader.budget,
    }
}

/// What one raw child reads as on its own: nothing for unread or unreadable ones.
fn normalized(kid: RawKid, depth: usize) -> Vec<Node> {
    match kid {
        RawKid::Element(n, _) if !is_unreadable_block(&n) => normalize_node(n, depth),
        RawKid::Text(nodes) => nodes
            .into_iter()
            .flat_map(|n| normalize_node(n, depth))
            .collect(),
        RawKid::Element(..) | RawKid::Skip => Vec::new(),
    }
}

fn old_of(fate: Fate, read: &[Node], tag: Option<&str>) -> Old {
    match fate {
        Fate::Kept(at) => {
            let in_place = read.get(at).is_some_and(|n| tag == Some(n.kind.as_str()));
            Old::Read { at, in_place }
        }
        Fate::Wrapped => Old::Reshaped,
        Fate::Lost => Old::Keep,
    }
}

fn element_tag(y: &XmlOut) -> Option<String> {
    match y {
        XmlOut::Element(e) => Some(e.tag().to_string()),
        XmlOut::Fragment(_) | XmlOut::Text(_) => None,
    }
}
