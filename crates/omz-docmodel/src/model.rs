// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The document tree (`ProseMirror` JSON shape) and the result types of the public API.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// One `ProseMirror` node: `{"type", "attrs", "content", "marks", "text"}`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct Node {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub attrs: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub content: Vec<Node>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<Mark>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// One `ProseMirror` mark: `{"type", "attrs"}`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct Mark {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub attrs: Map<String, Value>,
}

impl Node {
    pub fn element(kind: &str, attrs: Map<String, Value>, content: Vec<Node>) -> Node {
        Node {
            kind: kind.to_string(),
            attrs,
            content,
            ..Node::default()
        }
    }

    pub fn text(text: &str, marks: Vec<Mark>) -> Node {
        Node {
            kind: "text".to_string(),
            text: Some(text.to_string()),
            marks,
            ..Node::default()
        }
    }

    pub fn is_text(&self) -> bool {
        self.kind == "text"
    }

    /// The string attribute `name`, if set.
    pub fn attr_str(&self, name: &str) -> Option<&str> {
        self.attrs.get(name).and_then(Value::as_str)
    }

    /// The node's `blockId`, if it has one.
    pub fn block_id(&self) -> Option<&str> {
        self.attr_str("blockId")
    }

    /// Concatenated text of this node's descendants (inline atoms contribute nothing).
    pub fn plain_text(&self) -> String {
        let mut out = String::new();
        collect_text(self, &mut out);
        out
    }
}

fn collect_text(node: &Node, out: &mut String) {
    if let Some(t) = &node.text {
        out.push_str(t);
    }
    for child in &node.content {
        collect_text(child, out);
    }
}

impl Mark {
    pub fn new(kind: &str) -> Mark {
        Mark {
            kind: kind.to_string(),
            attrs: Map::new(),
        }
    }
}

/// A validated document: the root `doc` node, every attr filled, every block id assigned.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Doc(pub(crate) Node);

impl Doc {
    /// An empty document: one empty paragraph with a fresh block id.
    pub fn empty() -> Doc {
        super::repair::repair(Node::element("doc", Map::new(), Vec::new()))
    }

    pub fn root(&self) -> &Node {
        &self.0
    }

    /// The top-level blocks.
    pub fn blocks(&self) -> &[Node] {
        &self.0.content
    }

    pub fn into_node(self) -> Node {
        self.0
    }

    /// `ProseMirror` JSON (`content_json`).
    pub fn to_json(&self) -> Value {
        serde_json::to_value(&self.0).unwrap_or(Value::Null)
    }

    /// Finds the node carrying `block_id` anywhere in the tree.
    pub fn find_block(&self, block_id: &str) -> Option<&Node> {
        find_block(&self.0, block_id)
    }
}

fn find_block<'a>(node: &'a Node, id: &str) -> Option<&'a Node> {
    if node.block_id() == Some(id) {
        return Some(node);
    }
    node.content.iter().find_map(|c| find_block(c, id))
}

/// Why `validate` refused a document. `path` is a JSON-pointer-like path to the offending node.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error, Serialize)]
#[error("{message} (at {path})")]
pub struct SchemaError {
    pub code: SchemaErrorCode,
    pub path: String,
    pub message: String,
    /// The limit passed (`table_too_large`: `MAX_TABLE_CELLS`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    /// The block the error is about (`table_too_large`: the table's id).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaErrorCode {
    NotANode,
    UnknownNode,
    UnknownMark,
    UnknownAttr,
    BadAttr,
    MissingAttr,
    BadContent,
    BadMarks,
    BadText,
    TooDeep,
    TooLarge,
    /// A string holds U+0000, which PostgreSQL `text` and `jsonb` cannot store.
    InvalidCharacter,
    /// A write creates a table over `MAX_TABLE_CELLS` cells, or grows one already over it (`limit`, `block_id`).
    TableTooLarge,
}

impl SchemaError {
    pub(crate) fn new(
        code: SchemaErrorCode,
        path: &str,
        message: impl Into<String>,
    ) -> SchemaError {
        let path = if path.is_empty() {
            "/".into()
        } else {
            path.into()
        };
        SchemaError {
            code,
            path,
            message: message.into(),
            limit: None,
            block_id: None,
        }
    }
}

/// A heading for the outline rail and `#h-` deep links.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    /// The heading anchor id (`#h-<id>`): the heading's blockId.
    pub id: Option<String>,
    #[serde(rename = "blockId")]
    pub block_id: Option<String>,
}

/// Everything a page points at: drives backlinks, mentions, attachment checks.
#[derive(Clone, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Refs {
    /// External and internal URLs from links, link cards, embeds and image sources (deduplicated, in order).
    pub links: Vec<String>,
    /// Page ids from `pageLink`, `include`, `childPages` (deduplicated, in order).
    #[serde(rename = "pageIds")]
    pub page_ids: Vec<String>,
    /// Person ids of the mentions that have one (bare uuids). A mention with both an id and an email lists its id.
    pub mentions: Vec<String>,
    /// The address as written of every mention with no id: it names no person (comment bodies stamp ids first).
    #[serde(rename = "mentionEmails")]
    pub mention_emails: Vec<String>,
    /// Blob ids from images and files.
    #[serde(rename = "blobIds")]
    pub blob_ids: Vec<String>,
    /// Page attachment ids from images and files.
    #[serde(rename = "attachmentIds")]
    pub attachment_ids: Vec<String>,
    /// Entities linked with `entityLink` as `kind:id`.
    pub entities: Vec<String>,
}
