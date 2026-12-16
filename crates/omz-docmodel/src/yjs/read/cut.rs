// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The page budget's cut as the reader tracks it (the first child left out, blocks it dropped whole), what the
//! children being read sit in, and, for render reads, the stand-ins where markers go.
use super::{RawKid, Reader};
use crate::model::Node;
use crate::render::ReadKind;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use crate::yjs::budget::Budget;
use std::collections::HashMap;
use std::sync::OnceLock;
use yrs::ReadTxn;
use yrs::types::xml::XmlOut;

/// A child the budget left out, at its path from the fragment, with its enclosing block's id; a block outranks
/// inline content and text.
pub(super) struct Left {
    pub y: XmlOut,
    pub path: Vec<usize>,
    pub block: bool,
    pub holder: Option<String>,
}

/// The cut so far: the child `finish` reports, whether the cut's stand-in is placed, and the blocks the cut ran
/// through and left out whole (id → enclosing block id).
#[derive(Default)]
pub(super) struct Cut {
    pub left: Option<Left>,
    marked: bool,
    pub gone: HashMap<String, Option<String>>,
}

/// What the children being read sit in: code, inline content, and whether a block stand-in fits there.
#[derive(Clone, Copy)]
pub(super) struct Ctx {
    pub code: bool,
    inline: bool,
    blocks: bool,
}

impl Ctx {
    /// The page fragment's children.
    pub(super) const PAGE: Ctx = Ctx {
        code: false,
        inline: false,
        blocks: true,
    };

    /// The children of a `kind` element.
    pub(super) fn of(kind: &str) -> Ctx {
        let s = schema();
        let Some((t, spec)) = s.node(kind) else {
            return Ctx {
                code: false,
                inline: false,
                blocks: false,
            };
        };
        Ctx {
            code: spec.code,
            inline: spec.code || spec.inline_content(s),
            blocks: takes_paragraph(t),
        }
    }
}

/// True when a paragraph fits in node type `t` as itself or wrapped once (a list item, a table cell, a column).
fn takes_paragraph(t: usize) -> bool {
    static TABLE: OnceLock<Vec<bool>> = OnceLock::new();
    TABLE
        .get_or_init(paragraph_table)
        .get(t)
        .copied()
        .unwrap_or(false)
}

fn paragraph_table() -> Vec<bool> {
    let s = schema();
    let Some((p, _)) = s.node("paragraph") else {
        return Vec::new();
    };
    let starts = |x: usize| {
        s.nodes
            .get(x)
            .and_then(|n| n.content.as_ref())
            .is_some_and(|c| c.step(&c.start(), p).is_some())
    };
    let takes = |x: usize| x == p || starts(x);
    s.nodes
        .iter()
        .map(|n| {
            n.content
                .as_ref()
                .is_some_and(|c| c.allowed.iter().any(|&x| takes(x)))
        })
        .collect()
}

flag! {
    /// Where the budget cut came: before this child, or in it.
    pub(super) enum CutAt { Earlier, Here }
}

impl<T: ReadTxn> Reader<'_, T> {
    /// Notes Yjs child `i` as left out by the budget when the cut came in it (`!was`) or nothing better is noted.
    pub(super) fn leave(&mut self, child: &XmlOut, i: usize, was: CutAt) {
        let Some(block) = left_kind(child) else {
            return;
        };
        let weaker = self.cut.left.as_ref().is_none_or(|l| block && !l.block);
        if was == CutAt::Here || weaker {
            let mut path = self.path.clone();
            path.push(i);
            let holder = self.stack.last().cloned();
            self.cut.left = Some(Left {
                y: child.clone(),
                path,
                block,
                holder,
            });
        }
    }

    /// A block (`id`, if it has one) the cut ran through and left out whole: a stand-in inside goes with it.
    pub(super) fn cut_short_out(&mut self, id: Option<&str>) {
        self.cut.marked = false;
        if let Some(id) = id {
            self.cut
                .gone
                .insert(id.to_string(), self.stack.last().cloned());
        }
    }

    /// Render reads: the stand-in of the unknown element just reported, inline in a textblock, else a block (none
    /// in code, none where no block fits: directly in a table or a decision list).
    pub(super) fn unknown_standin(&self, depth: usize) -> RawKid {
        let Some(s) = self.render else {
            return RawKid::Skip;
        };
        let node = match (self.ctx.inline, self.ctx.code) {
            (true, false) => s.inline(),
            _ if self.ctx.blocks && depth < MAX_DEPTH => s.block(ReadKind::Whole),
            _ => return RawKid::Skip,
        };
        RawKid::Element(node, Budget::spent())
    }

    /// Render reads: the cut's stand-in, once, where the read stopped and a block fits; a container the cut leaves
    /// out whole takes it along, and the level above puts it again.
    pub(super) fn cut_standin(&mut self, depth: usize) -> Option<RawKid> {
        let s = self
            .render
            .filter(|_| !self.cut.marked && self.ctx.blocks && depth < MAX_DEPTH)?;
        self.cut.marked = true;
        Some(RawKid::Element(s.block(ReadKind::Cut), Budget::spent()))
    }

    /// False for a stand-in: whether a container the cut ran through is kept ignores them.
    pub(super) fn is_read(&self, n: &Node) -> bool {
        self.render.is_none_or(|s| !s.is_standin(n))
    }
}

/// `Some(is a block)` for a child the budget can leave out: an element of a known type or a text run.
fn left_kind(child: &XmlOut) -> Option<bool> {
    match child {
        XmlOut::Element(el) => schema().node(el.tag()).map(|(_, s)| !s.inline),
        XmlOut::Text(_) => Some(false),
        XmlOut::Fragment(_) => None,
    }
}
