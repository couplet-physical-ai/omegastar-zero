//! The blocks of a document the rebase tracks one by one (nodes whose children all carry ids are containers;
//! tables and column layouts are leaves) with what the generator needs to edit them validly.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
#![expect(
    clippy::struct_excessive_bools,
    reason = "a test case records independent flags"
)]
use omz_docmodel::{Doc, Node};
use serde_json::{Map, Value};

pub(crate) const TEXT: &[&str] = &[
    "paragraph",
    "heading",
    "decisionItem",
    "codeBlock",
    "mathBlock",
    "diagram",
];
const FLOW: &[&str] = &[
    "doc",
    "blockquote",
    "panel",
    "expand",
    "listItem",
    "taskItem",
];
const LISTS: &[&str] = &["bulletList", "orderedList", "taskList", "decisionList"];

#[derive(Clone, Debug)]
pub(crate) struct Block {
    /// `""` for the page.
    pub id: String,
    pub kind: String,
    pub attrs: Map<String, Value>,
    pub parent: Option<String>,
    pub siblings: usize,
    pub kids: Vec<String>,
    /// Its id and every id below it.
    pub subtree: Vec<String>,
    /// Ids inside a leaf (a table's cell paragraphs).
    pub inner: Vec<String>,
    pub removable: bool,
    /// A block in flow content (not an item's first paragraph): it may move to another flow parent.
    pub flow: bool,
    pub holds_flow: bool,
    pub is_item: bool,
    pub list_item: Option<&'static str>,
    /// A paragraph somewhere below (a table's text edit sets the first one).
    pub has_para: bool,
}

impl Block {
    pub(crate) fn parent_key(&self) -> String {
        self.parent.clone().unwrap_or_default()
    }

    pub(crate) fn key(&self) -> Option<String> {
        (!self.id.is_empty()).then(|| self.id.clone())
    }
}

#[derive(Default)]
pub(crate) struct Inventory {
    pub blocks: Vec<Block>,
    pub parents: Vec<Block>,
}

pub(crate) fn is_container(n: &Node) -> bool {
    !n.content.is_empty() && n.content.iter().all(|c| c.block_id().is_some())
}

fn ids_below(n: &Node, out: &mut Vec<String>) {
    for c in &n.content {
        out.extend(c.block_id().map(String::from));
        ids_below(c, out);
    }
}

impl Inventory {
    pub(crate) fn new(doc: &Doc) -> Inventory {
        let mut inv = Inventory::default();
        inv.add(doc.root(), None, 0, 1);
        inv
    }

    fn add(&mut self, n: &Node, parent: Option<&Node>, pos: usize, siblings: usize) {
        let mut b = block(n, parent, pos, siblings);
        let container = parent.is_none() || is_container(n);
        if container {
            b.kids = n
                .content
                .iter()
                .filter_map(|c| c.block_id().map(String::from))
                .collect();
        } else {
            ids_below(n, &mut b.inner);
        }
        ids_below(n, &mut b.subtree);
        b.subtree.push(b.id.clone());
        if container {
            self.parents.push(b.clone());
        }
        if parent.is_some() {
            self.blocks.push(b);
        }
        if container {
            n.content
                .iter()
                .enumerate()
                .for_each(|(i, c)| self.add(c, Some(n), i, n.content.len()));
        }
    }

    pub(crate) fn get(&self, id: &str) -> Option<&Block> {
        self.blocks.iter().find(|b| b.id == id)
    }
}

fn has_para(n: &Node) -> bool {
    n.content
        .iter()
        .any(|c| c.kind == "paragraph" || has_para(c))
}

fn block(n: &Node, parent: Option<&Node>, pos: usize, siblings: usize) -> Block {
    let pkind = parent.map_or("", |p| p.kind.as_str());
    let in_flow = FLOW.contains(&pkind);
    let item_first = matches!(pkind, "listItem" | "taskItem") && pos == 0;
    let item_kind = match n.kind.as_str() {
        "bulletList" | "orderedList" => Some("listItem"),
        "taskList" => Some("taskItem"),
        "decisionList" => Some("decisionItem"),
        _ => None,
    };
    Block {
        id: n.block_id().unwrap_or_default().to_string(),
        kind: n.kind.clone(),
        attrs: n.attrs.clone(),
        parent: parent.and_then(|p| p.block_id().map(String::from)),
        siblings,
        kids: Vec::new(),
        subtree: Vec::new(),
        inner: Vec::new(),
        removable: (in_flow && !item_first) || LISTS.contains(&pkind),
        flow: in_flow && !item_first,
        holds_flow: parent.is_none() || FLOW.contains(&n.kind.as_str()),
        is_item: matches!(n.kind.as_str(), "listItem" | "taskItem"),
        list_item: item_kind,
        has_para: has_para(n),
    }
}
