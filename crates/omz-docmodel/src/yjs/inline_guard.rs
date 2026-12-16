// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The pre-write check of whole-page writes: an edited textblock must keep the placeholder of every inline element
//! the read could not show (`@Ana`, `<!-- os-unknown -->`), else the write is refused (README, unread content).
mod by_reading;
mod error;
mod html;
mod places;
mod tokens;
mod written;

use super::budget::Budget;
use super::kids::{Kids, Old, read_kids};
use super::read::Owners;
use super::text::unread_kids;
use super::write::{Pre, write_y_tracked};
use crate::markdown;
use crate::model::{Doc, Node};
use crate::render::marker::MD_UNKNOWN;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
pub use by_reading::write_y_checked_by_reading;
use error::dedup;
pub use error::{UnreadBlock, UnreadInline};
use std::collections::{HashMap, HashSet};
use std::mem;
use written::is_inline;
pub use written::{AttrReplaced, Kept, KeptWhy, Written};
use yrs::types::xml::XmlOut;
use yrs::{ReadTxn, TransactionMut, XmlElementRef, XmlFragmentRef};

/// The body of a whole-page write as the agent sent it: where its placeholders are.
#[derive(Clone, Copy, Debug)]
pub enum WriteSource<'a> {
    /// A JSON document: an unknown inline element has no placeholder (it stays in place); lossy atoms read as text.
    Json,
    /// Markdown: `<!-- os-unknown -->` per unknown inline element (real comments outside code only).
    Markdown(&'a str),
    /// HTML: `span.os-unknown` per unknown inline element (outside `pre`/`code`).
    Html(&'a str),
}

/// Checks `next` (what `write_y` will write into `frag`) against the stored page: refuses a textblock `next` keeps
/// and edits that lost a placeholder (a lossy atom's text, or a real marker). Omitted and unchanged blocks pass.
pub fn check_unread_inline(
    txn: &impl ReadTxn,
    frag: &XmlFragmentRef,
    next: &Doc,
    source: WriteSource<'_>,
) -> Result<(), UnreadInline> {
    let marks = Marks::of(source);
    let hints = Hints::of(marks.as_ref(), &index(next));
    check_with(txn, &Pre::read(txn, frag), next, (marks.as_ref(), &hints)).map(drop)
}

/// The server's whole-page write: `check_unread_inline`, then `write_y` placing marked unknown inline elements at
/// their markers (one page read for both). Refused: nothing written; else `Written`, from what the write did.
pub fn write_y_checked(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    next: &Doc,
    source: WriteSource<'_>,
) -> Result<Written, UnreadInline> {
    let marks = Marks::of(source);
    let hints = Hints::of(marks.as_ref(), &index(next));
    let pre = Pre::read(&*txn, frag);
    let left = check_with(&*txn, &pre, next, (marks.as_ref(), &hints))?;
    let wrote = write_y_tracked(txn, frag, next, &hints, &pre);
    Ok(written::of_write(&*txn, &pre, (&left, wrote), next))
}

/// An element the page read left out (unknown, unreadable, too deep, past the limits, or dropped by the fit), at
/// its depth: no write touches it.
type Left = (XmlElementRef, usize);

/// The check over the page read `pre`; passed: the elements that read left out, in document order.
fn check_with<T: ReadTxn>(
    txn: &T,
    pre: &Pre,
    next: &Doc,
    (marks, hints): (Option<&(Marks, &str)>, &Hints),
) -> Result<Vec<Left>, UnreadInline> {
    let (held, left) = (Vec::new(), Vec::new());
    let mut walk = Walk {
        txn,
        owners: &pre.owners,
        next: index(next),
        hints,
        held,
        left,
    };
    walk.kids(&pre.kids, (2, true), &mut Vec::new());
    let blocks = refused(&walk.held, marks);
    if blocks.is_empty() {
        Ok(walk.left)
    } else {
        Err(UnreadInline { blocks })
    }
}

/// Markers per block id as written (`""`: outside any block) and every id the source writes. `failed`: markers
/// could not be counted, so none counts as present (every edited block that needs one is refused).
#[derive(Default)]
pub(super) struct Marks {
    pub per_id: HashMap<String, usize>,
    pub ids: HashSet<String>,
    pub failed: bool,
    /// Unit offsets of the real markers in each textblock that carries its id, and that textblock's length.
    pub at: HashMap<String, Vec<usize>>,
    pub len: HashMap<String, usize>,
}

impl Marks {
    /// The markers of a source, with the placeholder text a refusal names; `None` for JSON (it has none).
    fn of(source: WriteSource<'_>) -> Option<(Marks, &'static str)> {
        match source {
            WriteSource::Json => None,
            WriteSource::Markdown(md) => Some((markdown(md), MD_UNKNOWN)),
            WriteSource::Html(h) => Some((html::count(h), "span.os-unknown")),
        }
    }
}

fn markdown(md: &str) -> Marks {
    tokens::count(md, MD_UNKNOWN, markdown::parse_raw)
}

/// Per block id, the unit offsets in `next` where the source put its markers: they place unknown inline elements.
#[derive(Default)]
pub(crate) struct Hints(HashMap<String, Vec<usize>>);

impl Hints {
    /// Offsets for the blocks whose written length matches `next` (so the offsets point into the same text).
    fn of(marks: Option<&(Marks, &str)>, next: &HashMap<&str, &Node>) -> Hints {
        let Some((m, _)) = marks else {
            return Hints::default();
        };
        let fits = |id: &str| {
            next.get(id)
                .is_some_and(|n| m.len.get(id) == Some(&units(n)))
        };
        Hints(
            m.at.iter()
                .filter(|(id, _)| fits(id))
                .map(|(id, v)| (id.clone(), v.clone()))
                .collect(),
        )
    }

    pub(super) fn get(&self, id: &str) -> Option<&[usize]> {
        self.0.get(id).map(Vec::as_slice)
    }
}

/// Inline units of a textblock (a character, or one inline atom), as the writer counts them.
fn units(n: &Node) -> usize {
    n.content
        .iter()
        .map(|c| {
            if c.is_text() {
                c.text.as_deref().map_or(0, |t| t.chars().count())
            } else {
                1
            }
        })
        .sum()
}

/// A read textblock holding unread inline elements: its read id and those of its ancestors (outermost first),
/// how many unknown elements need a marker, whether `next` edits its content, and the lost lossy texts.
struct Held {
    chain: Vec<String>,
    unknown: usize,
    /// `next` holds the block (same id and type); `edited`: with other content.
    present: bool,
    edited: bool,
    /// The edit touches an element that reads as nothing and that no marker placed.
    ambiguous: bool,
    lost: Vec<String>,
}

/// One walk of the page read: the textblocks to check, and the elements the read left out.
struct Walk<'a, T: ReadTxn> {
    txn: &'a T,
    owners: &'a Owners,
    next: HashMap<&'a str, &'a Node>,
    hints: &'a Hints,
    held: Vec<Held>,
    left: Vec<Left>,
}

impl<T: ReadTxn> Walk<'_, T> {
    /// The children (at `depth`) of a read container: left-out ones noted, read ones walked (`checked`: the
    /// container is in place up to the page, so its in-place children are checked).
    fn kids(&mut self, kids: &Kids, (depth, checked): (usize, bool), chain: &mut Vec<String>) {
        for (k, kid) in kids.kids.iter().enumerate() {
            match (&kid.old, &kid.y) {
                (Old::Keep, XmlOut::Element(el)) => self.left.push((el.clone(), depth)),
                (Old::Keep, _) => {}
                (_, XmlOut::Element(el)) => {
                    let old = kids.node(k).filter(|_| checked && kids.in_place(k));
                    self.element((el, kid.inner), old, depth, chain);
                }
                _ => {}
            }
        }
    }

    /// A read element: a textblock is checked when in place (`old`, its read node); a container below the limits
    /// is walked, as the page holds it.
    fn element(
        &mut self,
        at: (&XmlElementRef, Budget),
        old: Option<&Node>,
        depth: usize,
        chain: &mut Vec<String>,
    ) {
        let tag = at.0.tag().to_string();
        let pushed = old
            .and_then(Node::block_id)
            .map(|id| chain.push(id.to_string()))
            .is_some();
        match old {
            Some(old) if textlike(&tag) => self.textblock(at, old, depth, chain),
            _ if textlike(&tag) || depth >= MAX_DEPTH || is_inline(&tag) => {}
            _ => {
                let kids = read_kids(self.txn, self.owners, (at.0, tag.as_str()), depth + 1, at.1);
                self.kids(&kids, (depth + 1, old.is_some()), chain);
            }
        }
        if pushed {
            chain.pop();
        }
    }

    fn textblock(
        &mut self,
        at: (&XmlElementRef, Budget),
        old: &Node,
        depth: usize,
        chain: &[String],
    ) {
        let new = old
            .block_id()
            .and_then(|id| self.next.get(id))
            .filter(|n| n.kind == old.kind);
        let edited = new.is_some_and(|n| n.content != old.content);
        let content = new
            .filter(|_| edited)
            .map_or(old.content.as_slice(), |n| n.content.as_slice());
        let hint = old.block_id().and_then(|id| self.hints.get(id));
        let kids = unread_kids(
            self.txn,
            self.owners,
            at,
            (&old.kind, depth),
            (content, hint),
        );
        if kids.is_empty() {
            return;
        }
        let code = schema().node(&old.kind).is_some_and(|(_, s)| s.code);
        let unknown = if code {
            0
        } else {
            kids.iter().filter(|k| k.unknown).count()
        };
        let ambiguous = edited && kids.iter().any(|k| k.ambiguous);
        let lost = kids
            .into_iter()
            .filter(|k| !k.kept && !k.text.is_empty())
            .map(|k| k.text)
            .collect();
        let (chain, present) = (chain.to_vec(), new.is_some());
        self.held.push(Held {
            chain,
            unknown,
            present,
            edited,
            ambiguous,
            lost,
        });
    }
}

/// A node type whose children are inline content (or code text), as `write_y` edits it.
fn textlike(kind: &str) -> bool {
    schema()
        .node(kind)
        .is_some_and(|(_, s)| s.inline_content(schema()) || s.code)
}

/// Every node of `doc` with a block id, by id (the first holder; `Doc` ids are unique).
fn index(doc: &Doc) -> HashMap<&str, &Node> {
    let mut out = HashMap::new();
    let mut stack = vec![doc.root()];
    while let Some(n) = stack.pop() {
        if let Some(id) = n.block_id() {
            out.entry(id).or_insert(n);
        }
        stack.extend(&n.content);
    }
    out
}

/// The refused blocks: edited ones that lost a lossy text, that touch an element no marker placed, or (with markers)
/// that hold unknown elements in a scope (nearest id the source writes) with fewer real markers than elements.
fn refused(held: &[Held], marks: Option<&(Marks, &str)>) -> Vec<UnreadBlock> {
    let scope = |h: &Held| marks.map_or_else(|| own(h), |(m, _)| visible(h, &m.ids));
    let mut need: HashMap<String, usize> = HashMap::new();
    for h in held.iter().filter(|h| h.present && h.unknown > 0) {
        *need.entry(scope(h)).or_default() += h.unknown;
    }
    let mut out: Vec<UnreadBlock> = Vec::new();
    for h in held.iter().filter(|h| h.edited) {
        let s = scope(h);
        let mut placeholders = h.lost.clone();
        if let Some((m, marker)) = marks.filter(|_| h.unknown > 0) {
            let short = m.failed
                || m.per_id.get(&s).copied().unwrap_or(0) < need.get(&s).copied().unwrap_or(0);
            placeholders.extend(short.then(|| marker.to_string()));
        }
        let block_id = if s.is_empty() { own(h) } else { s };
        add(
            &mut out,
            UnreadBlock {
                block_id,
                placeholders,
                ambiguous: h.ambiguous,
            },
        );
    }
    out
}

fn own(h: &Held) -> String {
    h.chain.last().cloned().unwrap_or_default()
}

/// The innermost id of the block or an ancestor that the source writes (`""` when none is written).
fn visible(h: &Held, ids: &HashSet<String>) -> String {
    h.chain
        .iter()
        .rev()
        .find(|id| ids.contains(*id))
        .cloned()
        .unwrap_or_default()
}

fn add(out: &mut Vec<UnreadBlock>, mut new: UnreadBlock) {
    if new.placeholders.is_empty() && !new.ambiguous {
        return;
    }
    if let Some(b) = out.iter_mut().find(|b| b.block_id == new.block_id) {
        let all = mem::take(&mut b.placeholders)
            .into_iter()
            .chain(new.placeholders)
            .collect();
        b.placeholders = dedup(all);
        b.ambiguous |= new.ambiguous;
    } else {
        new.placeholders = dedup(new.placeholders);
        out.push(new);
    }
}
