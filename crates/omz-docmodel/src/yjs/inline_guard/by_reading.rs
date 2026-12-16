// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The test oracle of `write_y_checked`: its `Written` as it was first computed, by reading the page (a full read
//! before the write, a walk of the page after it, another full read when the page had attr fixes).
use super::written::{
    Holds, Kept, KeptWhy, Shape, Written, attr_of, deleted, element_id, ids_in_order, is_inline,
    left_out, reduced_why,
};
use super::{Hints, Marks, UnreadInline, WriteSource, check_with, index, textlike};
use crate::model::{Doc, Node};
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Budget;
use crate::yjs::kids::{Kids, Old, read_kids};
use crate::yjs::read::Owners;
use crate::yjs::text::has_unread;
use crate::yjs::values::item_id;
use crate::yjs::write::{Pre, root_kids, write_y_hinted};
use crate::yjs::{PageRead, read_full};
use std::collections::{BTreeMap, HashSet};
use yrs::types::xml::XmlOut;
use yrs::{ID, ReadTxn, TransactionMut, XmlElementRef, XmlFragmentRef};

/// The test oracle of `write_y_checked` (same check and write, `Written` read from the page), never called by the
/// product: `write_y_checked` must return the same `Written` and leave the same Yjs state.
#[doc(hidden)]
pub fn write_y_checked_by_reading(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    next: &Doc,
    source: WriteSource<'_>,
) -> Result<Written, UnreadInline> {
    let marks = Marks::of(source);
    let hints = Hints::of(marks.as_ref(), &index(next));
    check_with(
        &*txn,
        &Pre::read(&*txn, frag),
        next,
        (marks.as_ref(), &hints),
    )?;
    let before = read_full(&*txn, frag);
    let reduced = write_y_hinted(txn, frag, next, Some(&hints));
    Ok(written_by_reading(&*txn, frag, (&before, next), &reduced))
}

/// What the page holds beyond `next` after a write that reduced the elements with items `reduced`, the attr fixes
/// of `before` (the read before the write) it replaced, and the blocks of `before` it deleted.
fn written_by_reading<T: ReadTxn>(
    txn: &T,
    frag: &XmlFragmentRef,
    (before, next): (&PageRead, &Doc),
    reduced: &HashSet<ID>,
) -> Written {
    let owners = Owners::scan(txn, frag);
    let kids = root_kids(txn, &owners, frag);
    let mut walk = Walk {
        txn,
        owners: &owners,
        reduced,
        kept: Vec::new(),
    };
    walk.kids(&kids, (2, false), &mut Vec::new());
    let attrs_replaced = replaced(txn, frag, &before.damage.attr_fixes);
    let deleted = deleted(ids_in_order(before.doc.blocks()), next.root(), &walk.kept);
    Written {
        kept: walk.kept,
        attrs_replaced,
        deleted,
    }
}

/// The blocks still on the page whose fix the read after the write no longer reports (or reports for another attr:
/// a block reports its first fix only), so their stored value was replaced.
fn replaced<T: ReadTxn>(
    txn: &T,
    frag: &XmlFragmentRef,
    fixes: &BTreeMap<String, String>,
) -> Vec<super::AttrReplaced> {
    if fixes.is_empty() {
        return Vec::new();
    }
    let now = read_full(txn, frag);
    let mut out = Vec::new();
    let mut stack: Vec<&Node> = now.doc.blocks().iter().rev().collect();
    while let Some(n) = stack.pop() {
        let was = n.block_id().and_then(|id| Some((id, fixes.get(id)?)));
        if let Some((id, why)) =
            was.filter(|(id, why)| now.damage.attr_fixes.get(*id) != Some(*why))
        {
            out.push(super::AttrReplaced {
                id: id.to_string(),
                attr: attr_of(why),
            });
        }
        stack.extend(n.content.iter().rev());
    }
    out
}

struct Walk<'a, T: ReadTxn> {
    txn: &'a T,
    owners: &'a Owners,
    reduced: &'a HashSet<ID>,
    kept: Vec<Kept>,
}

impl<T: ReadTxn> Walk<'_, T> {
    /// Notes what the children (at `depth`) of a container keep; true when one is unread or holds unread content
    /// (only told for textblocks when `need`: an enclosing element was reduced and its reason depends on it).
    fn kids(&mut self, kids: &Kids, (depth, need): (usize, bool), path: &mut Vec<usize>) -> bool {
        let mut any = false;
        for (k, kid) in kids.kids.iter().enumerate() {
            path.push(k);
            any |= match (&kid.old, &kid.y) {
                (Old::Keep, XmlOut::Element(el)) => {
                    self.kept
                        .push(left_out(self.txn, self.owners, (el, depth), path));
                    true
                }
                (Old::Keep, _) => true,
                (_, XmlOut::Element(el)) => self.read(el, kid.inner, (depth, need), path),
                _ => false,
            };
            path.pop();
        }
        any
    }

    /// A read element: kept when the write reduced it (its reason told by what it still holds); walked below.
    fn read(
        &mut self,
        el: &XmlElementRef,
        inner: Budget,
        (depth, need): (usize, bool),
        path: &mut Vec<usize>,
    ) -> bool {
        let tag = el.tag().to_string();
        let slot = self
            .reduced
            .contains(&item_id(el))
            .then(|| element_id(self.txn, self.owners, el, path))
            .map(|id| {
                self.kept.push(Kept {
                    id,
                    why: KeptWhy::UnreadBlock,
                });
                self.kept.len() - 1
            });
        let holds = self.inside((el, &tag, inner), (depth, need || slot.is_some()), path);
        if let Some(k) = slot.and_then(|i| self.kept.get_mut(i)) {
            k.why = reduced_why(Holds::from(holds), Shape::from(textlike(&tag)));
        }
        holds
    }

    /// True when `el` (a read `tag` at `depth`) holds unread content; a container's kept children are noted.
    fn inside(
        &mut self,
        (el, tag, inner): (&XmlElementRef, &str, Budget),
        at: (usize, bool),
        path: &mut Vec<usize>,
    ) -> bool {
        let (depth, need) = at;
        if textlike(tag) {
            return need && has_unread(self.txn, self.owners, (el, inner), (tag, depth));
        }
        if depth >= MAX_DEPTH || is_inline(tag) {
            return false;
        }
        let kids = read_kids(self.txn, self.owners, (el, tag), depth + 1, inner);
        self.kids(&kids, (depth + 1, need), path)
    }
}
