// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Stand-ins: known nodes a render read puts where markers go, so `repair` fits them like content (a table cell
//! holding only an unknown element needs no filler paragraph); `swap` turns them into markers after the repair.
use super::marker::{CUT, UNKNOWN, UNKNOWN_INLINE};
use crate::model::Node;
use serde_json::{Map, Value};
use std::mem;

const BLOCK: char = 'b';
const CUT_TAG: char = 'c';
const INLINE: char = 'i';

/// The tokens of one render read.
pub(crate) struct Standins {
    token: String,
}

flag! {
    /// Whether a read was cut by the budget.
    pub(crate) enum ReadKind { Cut, Whole }
}

impl Standins {
    /// A random token per read, so no page content can pass for a stand-in.
    pub(crate) fn fresh() -> Standins {
        Standins {
            token: format!("\u{e000}os-render:{}:", uuid::Uuid::new_v4().simple()),
        }
    }

    /// A paragraph holding one tagged math atom: valid wherever a block is, also first in a list item.
    pub(crate) fn block(&self, cut: ReadKind) -> Node {
        let atom = self.atom(if cut == ReadKind::Cut { CUT_TAG } else { BLOCK });
        Node::element("paragraph", Map::new(), vec![atom])
    }

    /// A tagged math atom, for an unknown element inside a textblock.
    pub(crate) fn inline(&self) -> Node {
        self.atom(INLINE)
    }

    fn atom(&self, tag: char) -> Node {
        let latex = Value::String(format!("{}{tag}", self.token));
        Node::element(
            "math",
            Map::from_iter([("latex".to_string(), latex)]),
            Vec::new(),
        )
    }

    /// The tag of a stand-in atom.
    fn tag(&self, n: &Node) -> Option<char> {
        let rest = n
            .attr_str("latex")
            .filter(|_| n.kind == "math")?
            .strip_prefix(self.token.as_str())?;
        let mut chars = rest.chars();
        chars.next().filter(|_| chars.next().is_none())
    }

    /// The tag of a block stand-in (a paragraph holding only a block-tagged atom).
    fn block_tag(&self, n: &Node) -> Option<char> {
        match n.content.as_slice() {
            [atom] if n.kind == "paragraph" => self.tag(atom).filter(|t| *t != INLINE),
            _ => None,
        }
    }

    pub(crate) fn is_standin(&self, n: &Node) -> bool {
        self.tag(n).is_some() || self.block_tag(n).is_some()
    }

    /// Replaces every stand-in in `root` by its marker; returns the tree and how many markers it holds. A `cut`
    /// read whose stand-in found no place (it stood where repair could not keep it) ends the page with the marker.
    pub(crate) fn swap(&self, mut root: Node, cut: ReadKind) -> (Node, usize) {
        let mut tally = Tally::default();
        self.swap_kids(&mut root, &mut tally);
        if cut == ReadKind::Cut && !tally.cut {
            root.content
                .push(Node::element(CUT, Map::new(), Vec::new()));
            tally.markers += 1;
        }
        (root, tally.markers)
    }

    fn swap_kids(&self, n: &mut Node, tally: &mut Tally) {
        let kids = mem::take(&mut n.content);
        n.content = kids
            .into_iter()
            .filter_map(|k| self.swap_one(k, tally))
            .collect();
    }

    /// One node: its marker, itself with its children swapped, or nothing (a block tag left alone by repair).
    fn swap_one(&self, mut n: Node, tally: &mut Tally) -> Option<Node> {
        let kind = match (self.block_tag(&n), self.tag(&n)) {
            (Some(CUT_TAG), _) => CUT,
            (Some(_), _) => UNKNOWN,
            (None, Some(INLINE)) => UNKNOWN_INLINE,
            (None, Some(_)) => return None,
            (None, None) => {
                self.swap_kids(&mut n, tally);
                return Some(n);
            }
        };
        tally.markers += 1;
        tally.cut |= kind == CUT;
        Some(Node::element(kind, Map::new(), Vec::new()))
    }
}

/// Markers placed so far, and whether the cut's is one of them.
#[derive(Default)]
struct Tally {
    markers: usize,
    cut: bool,
}
