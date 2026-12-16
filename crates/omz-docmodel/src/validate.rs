// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Strict validation of `ProseMirror` JSON from REST/MCP callers: unknown or malformed content is refused.
mod json;

use crate::attrs::{self, Check};
use crate::ids::IdFiller;
use crate::model::{Doc, Mark, Node, SchemaError, SchemaErrorCode as Code};
use crate::norm::{fixup_tree, merge_text, sort_marks};
use crate::schema::{AttrSpec, Schema, schema};
use json::{drop_flat, has_nul, nests_within};
use serde_json::{Map, Value};

/// Deepest node nesting accepted (doc = 1).
pub const MAX_DEPTH: usize = 48;
/// Most nodes in one document.
pub const MAX_NODES: usize = 250_000;
/// Most text in one document, in bytes.
pub const MAX_TEXT: usize = 16 << 20;
/// Most cells (rows × columns after spans, prosemirror-tables' `TableMap`) in one table a REST/MCP/import write
/// creates or grows, see `check_tables`. A stored table over it is never cut; a write may keep or shrink it.
pub const MAX_TABLE_CELLS: usize = 20_000;
/// JSON nesting no valid document needs (two levels per node, then marks and attr values): deeper input is
/// refused before it is walked and dropped without recursion.
const MAX_JSON_DEPTH: usize = 2 * MAX_DEPTH + 8;

/// Validates a whole document (`{"type":"doc",...}`), sanitizes URLs and fills block ids.
pub fn validate(json: Value) -> Result<Doc, SchemaError> {
    let json = shallow(json, "")?;
    let s = schema();
    let mut v = Validator {
        s,
        nodes: 0,
        text: 0,
    };
    let mut root = v.node(json, "", 1)?;
    if root.kind != s.top_name() {
        return Err(SchemaError::new(
            Code::BadContent,
            "",
            format!("the root must be `{}`", s.top_name()),
        ));
    }
    fixup_tree(&mut root);
    check_tree(s, &root, "")?;
    IdFiller::default().fill(s, &mut root);
    Ok(Doc(root))
}

/// Validates a list of blocks to be placed in `parent` (a node type name); used by block ops.
pub fn validate_blocks(blocks: Vec<Value>, path: &str) -> Result<Vec<Node>, SchemaError> {
    let Value::Array(blocks) = shallow(Value::Array(blocks), path)? else {
        return Ok(Vec::new());
    };
    let mut v = Validator {
        s: schema(),
        nodes: 0,
        text: 0,
    };
    let mut out = Vec::with_capacity(blocks.len());
    for (i, b) in blocks.into_iter().enumerate() {
        let p = format!("{path}/{i}");
        let mut n = v.node(b, &p, 2)?;
        fixup_tree(&mut n);
        check_tree(v.s, &n, &p)?;
        out.push(n);
    }
    Ok(out)
}

struct Validator<'a> {
    s: &'a Schema,
    nodes: usize,
    text: usize,
}

impl Validator<'_> {
    fn node(&mut self, json: Value, path: &str, depth: usize) -> Result<Node, SchemaError> {
        self.budget(path, depth)?;
        let Value::Object(mut obj) = json else {
            return Err(SchemaError::new(
                Code::NotANode,
                path,
                "expected a node object",
            ));
        };
        let kind = take_str(&mut obj, "type")
            .ok_or_else(|| SchemaError::new(Code::NotANode, path, "missing `type`"))?;
        if kind.contains('\0') {
            return Err(nul(path, "`type`"));
        }
        let (_, spec) = self.s.node(&kind).ok_or_else(|| {
            SchemaError::new(Code::UnknownNode, path, format!("unknown node `{kind}`"))
        })?;
        if spec.is_text() {
            return self.text_node(obj, path);
        }
        self.element(kind, obj, path, depth)
    }

    fn element(
        &mut self,
        kind: String,
        mut obj: Map<String, Value>,
        path: &str,
        depth: usize,
    ) -> Result<Node, SchemaError> {
        let Some((_, spec)) = self.s.node(&kind) else {
            return Err(SchemaError::new(Code::UnknownNode, path, "unknown node"));
        };
        let attrs = Self::attrs(&kind, &spec.attrs, obj.remove("attrs"), path)?;
        let marks = self.marks(obj.remove("marks"), path)?;
        if !marks.is_empty() && !spec.inline {
            return Err(SchemaError::new(
                Code::BadMarks,
                path,
                "only inline nodes carry marks",
            ));
        }
        let content = self.children(&kind, obj.remove("content"), path, depth)?;
        reject_extra(&obj, path)?;
        Ok(Node {
            kind,
            attrs,
            content,
            marks,
            text: None,
        })
    }

    fn budget(&mut self, path: &str, depth: usize) -> Result<(), SchemaError> {
        self.nodes += 1;
        if depth > MAX_DEPTH {
            return Err(SchemaError::new(
                Code::TooDeep,
                path,
                format!("nesting deeper than {MAX_DEPTH}"),
            ));
        }
        if self.nodes > MAX_NODES {
            return Err(SchemaError::new(
                Code::TooLarge,
                path,
                format!("more than {MAX_NODES} nodes"),
            ));
        }
        Ok(())
    }

    fn text_node(&mut self, mut obj: Map<String, Value>, path: &str) -> Result<Node, SchemaError> {
        let text = take_str(&mut obj, "text").filter(|t| !t.is_empty());
        let text = text.ok_or_else(|| {
            SchemaError::new(Code::BadText, path, "text nodes need non-empty `text`")
        })?;
        if text.contains('\0') {
            return Err(nul(path, "`text`"));
        }
        self.text += text.len();
        if self.text > MAX_TEXT {
            return Err(SchemaError::new(
                Code::TooLarge,
                path,
                "more than 16 MiB of text",
            ));
        }
        let marks = self.marks(obj.remove("marks"), path)?;
        reject_extra(&obj, path)?;
        Ok(Node::text(&text, marks))
    }

    fn attrs(
        owner: &str,
        specs: &[AttrSpec],
        given: Option<Value>,
        path: &str,
    ) -> Result<Map<String, Value>, SchemaError> {
        let mut given = match given {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(m)) => m,
            Some(_) => {
                return Err(SchemaError::new(
                    Code::BadAttr,
                    path,
                    "`attrs` must be an object",
                ));
            }
        };
        if given.iter().any(|(k, v)| k.contains('\0') || has_nul(v)) {
            return Err(nul(path, &format!("an attr of `{owner}`")));
        }
        let mut out = Map::new();
        for spec in specs {
            let v = attr_value(owner, spec, given.remove(&spec.name), path)?;
            out.insert(spec.name.clone(), v);
        }
        match given.keys().next() {
            Some(k) => Err(SchemaError::new(
                Code::UnknownAttr,
                path,
                format!("`{owner}` has no attr `{k}`"),
            )),
            None => match attrs::length_off(specs, &out) {
                Some(a) => Err(SchemaError::new(
                    Code::BadAttr,
                    path,
                    attrs::length_reason(owner, a),
                )),
                None => Ok(out),
            },
        }
    }

    fn marks(&self, given: Option<Value>, path: &str) -> Result<Vec<Mark>, SchemaError> {
        let list = match given {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(Value::Array(a)) => a,
            Some(_) => {
                return Err(SchemaError::new(
                    Code::BadMarks,
                    path,
                    "`marks` must be an array",
                ));
            }
        };
        let mut out = Vec::with_capacity(list.len());
        for m in list {
            if let Some(mark) = self.mark(m, path)? {
                out.push(mark);
            }
        }
        sort_marks(self.s, &mut out).map_err(|e| SchemaError::new(Code::BadMarks, path, e))?;
        Ok(out)
    }

    /// One mark; `None` when it was a link whose URL was unsafe (the link is dropped, the text kept).
    fn mark(&self, json: Value, path: &str) -> Result<Option<Mark>, SchemaError> {
        let Value::Object(mut obj) = json else {
            return Err(SchemaError::new(
                Code::BadMarks,
                path,
                "a mark must be an object",
            ));
        };
        let kind = take_str(&mut obj, "type")
            .ok_or_else(|| SchemaError::new(Code::BadMarks, path, "mark without `type`"))?;
        if kind.contains('\0') {
            return Err(nul(path, "a mark's `type`"));
        }
        let (_, spec) = self.s.mark(&kind).ok_or_else(|| {
            SchemaError::new(Code::UnknownMark, path, format!("unknown mark `{kind}`"))
        })?;
        let attrs = Self::attrs(&kind, &spec.attrs, obj.remove("attrs"), path)?;
        reject_extra(&obj, path)?;
        let unsafe_link = kind == "link" && attrs.get("href").is_none_or(Value::is_null);
        Ok((!unsafe_link).then_some(Mark { kind, attrs }))
    }

    fn children(
        &mut self,
        kind: &str,
        given: Option<Value>,
        path: &str,
        depth: usize,
    ) -> Result<Vec<Node>, SchemaError> {
        let list = match given {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(a)) => a,
            Some(_) => {
                return Err(SchemaError::new(
                    Code::BadContent,
                    path,
                    "`content` must be an array",
                ));
            }
        };
        let mut out = Vec::with_capacity(list.len());
        for (i, c) in list.into_iter().enumerate() {
            out.push(self.node(c, &format!("{path}/content/{i}"), depth + 1)?);
        }
        let out = merge_text(out);
        self.check_content(kind, &out, path)?;
        Ok(out)
    }

    fn check_content(&self, kind: &str, children: &[Node], path: &str) -> Result<(), SchemaError> {
        let Some((_, spec)) = self.s.node(kind) else {
            return Ok(());
        };
        let Some(expr) = &spec.content else {
            return if children.is_empty() {
                Ok(())
            } else {
                Err(SchemaError::new(
                    Code::BadContent,
                    path,
                    format!("`{kind}` is a leaf"),
                ))
            };
        };
        let types: Vec<usize> = children
            .iter()
            .filter_map(|c| self.s.node(&c.kind).map(|(i, _)| i))
            .collect();
        if !expr.matches(&types) {
            let names: Vec<&str> = children.iter().map(|c| c.kind.as_str()).collect();
            return Err(SchemaError::new(
                Code::BadContent,
                path,
                format!("`{kind}` cannot contain [{}]", names.join(", ")),
            ));
        }
        self.check_child_marks(kind, spec.marks.as_deref(), children, path)
    }

    fn check_child_marks(
        &self,
        kind: &str,
        allowed: Option<&[usize]>,
        children: &[Node],
        path: &str,
    ) -> Result<(), SchemaError> {
        let Some(allowed) = allowed else {
            return Ok(());
        };
        let bad = children.iter().flat_map(|c| &c.marks).find(|m| {
            self.s
                .mark(&m.kind)
                .is_none_or(|(i, _)| !allowed.contains(&i))
        });
        match bad {
            Some(m) => Err(SchemaError::new(
                Code::BadMarks,
                path,
                format!("`{kind}` does not allow mark `{}`", m.kind),
            )),
            None => Ok(()),
        }
    }
}

fn attr_value(
    owner: &str,
    spec: &AttrSpec,
    given: Option<Value>,
    path: &str,
) -> Result<Value, SchemaError> {
    let Some(v) = given else {
        return Ok(spec.default.clone());
    };
    match attrs::check_given(spec, v) {
        Check::Ok(v) | Check::Sanitized(v) => Ok(v),
        Check::Bad(why) => Err(SchemaError::new(
            Code::BadAttr,
            path,
            format!("`{owner}`: {why}"),
        )),
    }
}

fn take_str(obj: &mut Map<String, Value>, key: &str) -> Option<String> {
    match obj.remove(key) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

fn reject_extra(obj: &Map<String, Value>, path: &str) -> Result<(), SchemaError> {
    match obj.keys().next() {
        Some(k) if k.contains('\0') => Err(nul(path, "a field name")),
        Some(k) => Err(SchemaError::new(
            Code::NotANode,
            path,
            format!("unexpected field `{k}`"),
        )),
        None => Ok(()),
    }
}

fn nul(path: &str, what: &str) -> SchemaError {
    let msg = format!("{what} holds U+0000 (NUL), which cannot be stored: remove it");
    SchemaError::new(Code::InvalidCharacter, path, msg)
}

/// `json` when it nests at most `MAX_JSON_DEPTH` levels; else refused before any walk, and dropped flat.
fn shallow(json: Value, path: &str) -> Result<Value, SchemaError> {
    if nests_within(&json, MAX_JSON_DEPTH) {
        return Ok(json);
    }
    drop_flat(json);
    Err(SchemaError::new(
        Code::TooDeep,
        path,
        format!("nesting deeper than {MAX_DEPTH}"),
    ))
}

/// Required attrs (`required`, or `requiredWithout` an unset attr) must be set after sanitizing: an unsafe or
/// foreign URL is refused here.
fn check_tree(s: &Schema, node: &Node, path: &str) -> Result<(), SchemaError> {
    if let Some(a) = s
        .node(&node.kind)
        .and_then(|(_, spec)| spec.missing_required(&node.attrs))
    {
        let why = if node.kind == "embed" {
            " (embeds need an https URL on an allow-listed provider)"
        } else {
            ""
        };
        let msg = format!("`{}` needs a valid {}{why}", node.kind, a.needed());
        return Err(SchemaError::new(Code::MissingAttr, path, msg));
    }
    for (i, c) in node.content.iter().enumerate() {
        check_tree(s, c, &format!("{path}/content/{i}"))?;
    }
    Ok(())
}
