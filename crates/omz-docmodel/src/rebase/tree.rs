//! One document as the rebase sees it: its block-id'd nodes in pre-order with parent, children and depth. A node
//! whose children all carry ids is a container (merged child by child); any other node is a leaf, taken whole.
use crate::model::Node;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use std::collections::HashMap;

/// The document root's index.
pub(super) const ROOT: usize = 0;

pub(super) struct Entry<'a> {
    pub node: &'a Node,
    /// `""` for the root.
    pub id: &'a str,
    pub parent: Option<usize>,
    pub kids: Vec<usize>,
    /// Index in the parent's `kids`.
    pub pos: usize,
    /// Node depth, the document being 1.
    pub depth: usize,
    pub leaf: bool,
}

pub(super) struct Tree<'a> {
    pub nodes: Vec<Entry<'a>>,
    by_id: HashMap<&'a str, usize>,
    /// Ids held inside a leaf (cell paragraphs of a table) → that leaf.
    inner: HashMap<&'a str, usize>,
}

/// Every child carries a block id: rows, cells and columns do not, so tables and layouts are leaves.
fn is_container(n: &Node) -> bool {
    let s = schema();
    !n.content.is_empty()
        && n.content
            .iter()
            .all(|c| s.has_block_id(&c.kind) && c.block_id().is_some())
}

impl<'a> Tree<'a> {
    pub(super) fn new(root: &'a Node) -> Tree<'a> {
        let mut t = Tree {
            nodes: Vec::new(),
            by_id: HashMap::new(),
            inner: HashMap::new(),
        };
        t.add(root, None, 0, 1);
        t
    }

    fn add(&mut self, n: &'a Node, parent: Option<usize>, pos: usize, depth: usize) -> usize {
        let i = self.nodes.len();
        let leaf = parent.is_some() && (depth >= MAX_DEPTH || !is_container(n));
        let id = if parent.is_some() {
            n.block_id().unwrap_or_default()
        } else {
            ""
        };
        self.nodes.push(Entry {
            node: n,
            id,
            parent,
            kids: Vec::new(),
            pos,
            depth,
            leaf,
        });
        if !id.is_empty() {
            self.by_id.entry(id).or_insert(i);
        }
        if leaf {
            n.content.iter().for_each(|c| self.add_inner(c, i));
            return i;
        }
        let kids = n
            .content
            .iter()
            .enumerate()
            .map(|(k, c)| self.add(c, Some(i), k, depth + 1))
            .collect();
        if let Some(e) = self.nodes.get_mut(i) {
            e.kids = kids;
        }
        i
    }

    fn add_inner(&mut self, n: &'a Node, leaf: usize) {
        if let Some(id) = n.block_id() {
            self.inner.entry(id).or_insert(leaf);
        }
        n.content.iter().for_each(|c| self.add_inner(c, leaf));
    }

    pub(super) fn get(&self, i: usize) -> Option<&Entry<'a>> {
        self.nodes.get(i)
    }

    /// The tracked node holding block id `id`.
    pub(super) fn id(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    /// The leaf holding block id `id` somewhere inside it.
    pub(super) fn inner(&self, id: &str) -> Option<usize> {
        self.inner.get(id).copied()
    }

    /// `id` is anywhere in the document.
    pub(super) fn has(&self, id: &str) -> bool {
        self.by_id.contains_key(id) || self.inner.contains_key(id)
    }

    pub(super) fn id_of(&self, i: usize) -> &'a str {
        self.get(i).map_or("", |e| e.id)
    }

    pub(super) fn parent(&self, i: usize) -> Option<usize> {
        self.get(i).and_then(|e| e.parent)
    }

    pub(super) fn kids(&self, i: usize) -> &[usize] {
        self.get(i).map_or(&[], |e| e.kids.as_slice())
    }

    /// The id of the sibling just before node `i` (`None`: first child).
    pub(super) fn prev_id(&self, i: usize) -> Option<&'a str> {
        let e = self.get(i)?;
        let before = e.pos.checked_sub(1)?;
        self.kids(e.parent?).get(before).map(|&k| self.id_of(k))
    }

    /// The children's ids of node `i`, in order.
    pub(super) fn kid_ids(&self, i: usize) -> impl Iterator<Item = &'a str> + '_ {
        self.kids(i).iter().map(|&k| self.id_of(k))
    }
}

/// The part of a node a side changes as one: kind and attrs for a container, everything for a leaf.
pub(super) fn own_eq(a: &Entry<'_>, b: &Entry<'_>) -> bool {
    match (a.leaf, b.leaf) {
        (true, true) => a.node == b.node,
        (false, false) => {
            a.node.kind == b.node.kind
                && a.node.attrs == b.node.attrs
                && a.node.marks == b.node.marks
        }
        _ => false,
    }
}
