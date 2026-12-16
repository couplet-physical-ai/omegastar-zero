// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The current page as a flat pre-order index of its block-level nodes: each with its canon (the same node read
//! back through the format), depth and subtree end, plus a block-id map. Built once, so pairing is O(1) a node.
use crate::model::Node;
use crate::schema::schema;
use std::collections::HashMap;
use std::ptr;

pub(super) struct Entry<'a> {
    pub node: &'a Node,
    /// The node as the format reads it back, while the round trip kept the tree shape down to here.
    canon: Option<&'a Node>,
    /// How many children the canon has (also for the page itself when only its blocks were read back).
    canon_len: Option<usize>,
    pub depth: usize,
    /// One past the last index of the subtree.
    pub end: usize,
    pub parent: Option<usize>,
    /// The block-level siblings before and after.
    pub prev: Option<usize>,
    pub next: Option<usize>,
}

pub(super) struct Index<'a> {
    nodes: Vec<Entry<'a>>,
    by_id: HashMap<&'a str, usize>,
}

/// Block-level nodes are paired and kept; inline content is compared as part of its textblock.
pub(super) fn is_block(n: &Node) -> bool {
    n.kind != "text" && schema().node(&n.kind).is_some_and(|(_, s)| !s.inline)
}

/// The block-level children of `n`.
pub(super) fn blocks(n: &Node) -> impl Iterator<Item = &Node> {
    n.content.iter().filter(|c| is_block(c))
}

/// Block-level nodes in `n`'s subtree, `n` included.
pub(super) fn size(n: &Node) -> usize {
    1 + blocks(n).map(size).sum::<usize>()
}

impl<'a> Index<'a> {
    /// `canon` is the whole page read back through the format.
    pub(super) fn new(root: &'a Node, canon: &'a Node) -> Index<'a> {
        let mut ix = Index {
            nodes: Vec::new(),
            by_id: HashMap::new(),
        };
        ix.add(root, Some(canon), None);
        ix
    }

    /// `blocks[i]` is the page's `i`-th block read back on its own (`None`: it did not read back as one block).
    pub(super) fn with_blocks(root: &'a Node, blocks: &[Option<&'a Node>]) -> Index<'a> {
        let mut ix = Index {
            nodes: Vec::new(),
            by_id: HashMap::new(),
        };
        ix.add_kids(root, None, Some(blocks.len()), None, |j| {
            blocks.get(j).copied().flatten()
        });
        ix
    }

    /// Children read back in place pair by position; when the round trip changed their count, by block id.
    fn add(&mut self, n: &'a Node, canon: Option<&'a Node>, parent: Option<usize>) {
        let kids = canon
            .filter(|k| k.content.len() == n.content.len())
            .map(|k| &k.content);
        let by_id: HashMap<&str, &'a Node> = match (canon, kids) {
            (Some(k), None) => k
                .content
                .iter()
                .filter_map(|c| Some((c.block_id()?, c)))
                .collect(),
            _ => HashMap::new(),
        };
        let moved = |j: usize| {
            n.content
                .get(j)
                .and_then(Node::block_id)
                .and_then(|id| by_id.get(id).copied())
        };
        self.add_kids(n, canon, canon.map(|k| k.content.len()), parent, |j| {
            kids.map_or_else(|| moved(j), |k| k.get(j))
        });
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "each argument is an independent input; a struct would only rename them"
    )]
    fn add_kids(
        &mut self,
        n: &'a Node,
        canon: Option<&'a Node>,
        canon_len: Option<usize>,
        parent: Option<usize>,
        kid: impl Fn(usize) -> Option<&'a Node>,
    ) {
        let i = self.nodes.len();
        let depth = parent.and_then(|p| self.get(p)).map_or(0, |e| e.depth + 1);
        self.nodes.push(Entry {
            node: n,
            canon,
            canon_len,
            depth,
            end: i + 1,
            parent,
            prev: None,
            next: None,
        });
        if let Some(id) = n.block_id() {
            self.by_id.entry(id).or_insert(i);
        }
        let mut prev: Option<usize> = None;
        for (j, c) in n.content.iter().enumerate().filter(|(_, c)| is_block(c)) {
            let at = self.nodes.len();
            self.add(c, kid(j), Some(i));
            self.link(prev, at);
            prev = Some(at);
        }
        let end = self.nodes.len();
        if let Some(e) = self.nodes.get_mut(i) {
            e.end = end;
        }
    }

    fn link(&mut self, prev: Option<usize>, at: usize) {
        if let Some(e) = prev.and_then(|p| self.nodes.get_mut(p)) {
            e.next = Some(at);
        }
        if let Some(e) = self.nodes.get_mut(at) {
            e.prev = prev;
        }
    }

    pub(super) fn len(&self) -> usize {
        self.nodes.len()
    }

    pub(super) fn get(&self, i: usize) -> Option<&Entry<'a>> {
        self.nodes.get(i)
    }

    /// Node `i` as the format reads it back, while the round trip kept the tree shape down to it.
    pub(super) fn canon(&self, i: usize) -> Option<&'a Node> {
        self.get(i).and_then(|e| e.canon)
    }

    /// The round trip changed how many children node `i` has: its children cannot pair by position.
    pub(super) fn reshaped(&self, i: usize) -> bool {
        self.get(i)
            .is_some_and(|e| e.canon_len.is_some_and(|l| l != e.node.content.len()))
    }

    /// The node holding block id `id`.
    pub(super) fn id(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    /// The indices of node `i`'s block-level children.
    pub(super) fn children(&self, i: usize) -> Vec<usize> {
        let mut out = Vec::new();
        let Some(end) = self.get(i).map(|e| e.end) else {
            return out;
        };
        let mut j = i + 1;
        while j < end {
            out.push(j);
            j = self.get(j).map_or(end, |e| e.end);
        }
        out
    }

    /// The node's id is written in the format (its canon carries it), so a new node may name it.
    pub(super) fn visible(&self, i: usize) -> bool {
        self.get(i).is_some_and(|e| {
            e.node.block_id().is_some() && e.canon.and_then(Node::block_id) == e.node.block_id()
        })
    }

    /// `n` (paired with node `i`) has `i`'s kind and as many children as `i` and its canon: children pair by position.
    pub(super) fn aligned(&self, i: usize, n: &Node) -> bool {
        let Some(e) = self.get(i) else { return false };
        let len = e.node.content.len();
        e.node.kind == n.kind && n.content.len() == len && e.canon_len == Some(len)
    }

    /// `n` is node `i` as the format reads it back: the agent did not touch it.
    pub(super) fn untouched(&self, i: usize, n: &Node) -> bool {
        self.get(i)
            .and_then(|e| e.canon)
            .is_some_and(|k| ptr::eq(k, n) || same_content(k, n))
    }
}

/// Equal ignoring block ids (formats that cannot carry some ids read fresh ones).
fn same_content(a: &Node, b: &Node) -> bool {
    a.kind == b.kind
        && a.text == b.text
        && a.marks == b.marks
        && attrs_equal(a, b)
        && a.content.len() == b.content.len()
        && a.content
            .iter()
            .zip(&b.content)
            .all(|(x, y)| same_content(x, y))
}

pub(super) fn attrs_equal(a: &Node, b: &Node) -> bool {
    let len = |n: &Node| n.attrs.len() - usize::from(n.attrs.contains_key("blockId"));
    len(a) == len(b)
        && a.attrs
            .iter()
            .all(|(k, v)| k == "blockId" || b.attrs.get(k) == Some(v))
}
