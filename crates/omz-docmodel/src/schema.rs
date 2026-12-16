// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The Tiptap schema mirror: `contract/docs/schema/schema.json` (owned by the editor), read at first use.
use crate::content::ContentExpr;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

/// The editor's schema file, embedded byte for byte.
pub const SCHEMA_JSON: &str = include_str!("../../../contract/docs/schema/schema.json");

static SCHEMA: LazyLock<Result<Schema, String>> = LazyLock::new(|| Schema::parse(SCHEMA_JSON));

/// The schema every function in this crate validates against.
pub(crate) fn schema() -> &'static Schema {
    match &*SCHEMA {
        Ok(s) => s,
        Err(_) => &FALLBACK,
    }
}

/// Why the embedded schema failed to load (`None` when it loaded); a test asserts `None`.
pub fn schema_error() -> Option<&'static str> {
    SCHEMA.as_ref().err().map(String::as_str)
}

/// The schema version this crate embeds. Never write a Yjs doc for a client older than this (A1 deploy order).
pub fn schema_version() -> u64 {
    schema().version
}

static FALLBACK: LazyLock<Schema> = LazyLock::new(|| {
    let minimal = r#"{"version":0,"topNode":"doc","nodes":[{"name":"doc","content":"block+","attrs":[]},
        {"name":"paragraph","group":"block","content":"inline*","attrs":[]},{"name":"text","group":"inline","attrs":[]}],"marks":[]}"#;
    Schema::parse(minimal).unwrap_or_default()
});

#[derive(Debug, Default)]
pub struct Schema {
    pub version: u64,
    /// The Yjs fragment name (`default`).
    pub fragment: String,
    pub top: usize,
    pub nodes: Vec<NodeSpec>,
    pub marks: Vec<MarkSpec>,
    node_index: HashMap<String, usize>,
    mark_index: HashMap<String, usize>,
}

#[derive(Debug)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent flags read from the schema or the writer state, not a state machine"
)]
pub struct NodeSpec {
    pub name: String,
    pub groups: Vec<String>,
    pub content: Option<ContentExpr>,
    pub inline: bool,
    pub atom: bool,
    pub code: bool,
    /// Carries the stable `blockId` attr (at any depth).
    pub block_id: bool,
    /// Marks allowed on this node's inline content; `None` means all.
    pub marks: Option<Vec<usize>>,
    pub attrs: Vec<AttrSpec>,
    pub dom: Option<DomSpec>,
}

#[derive(Debug)]
pub struct MarkSpec {
    pub name: String,
    pub attrs: Vec<AttrSpec>,
    /// Marks this mark cannot coexist with.
    pub excludes: Vec<usize>,
    pub dom: Option<DomSpec>,
}

/// The editor's HTML/clipboard element for a node or mark (`tag`, optional `data-type`).
#[derive(Debug, Clone, Deserialize)]
pub struct DomSpec {
    pub tag: String,
    #[serde(default)]
    pub child: Option<String>,
    #[serde(rename = "data-type", default)]
    pub data_type: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttrType {
    String,
    Integer,
    Number,
    Boolean,
    Enum,
    Uuid,
    Url,
    Date,
    IntegerArray,
}

#[derive(Debug, Clone, Deserialize)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent flags read from the schema or the writer state, not a state machine"
)]
pub struct AttrSpec {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: AttrType,
    #[serde(default)]
    pub default: Value,
    #[serde(default)]
    pub nullable: bool,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub values: Vec<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub schemes: Vec<String>,
    /// A `url` attr that also takes a same-origin path (`/…`, not `//`) or a fragment (`#…`): the link href.
    #[serde(default)]
    pub relative: bool,
    #[serde(rename = "maxLength", default)]
    pub max_length: Option<usize>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    /// Most items an `integerArray` holds.
    #[serde(rename = "maxItems", default)]
    pub max_items: Option<usize>,
    /// An `integerArray` holds exactly as many items as this other attr of the node (`colwidth`: `colspan`).
    #[serde(rename = "lengthEquals", default)]
    pub length_equals: Option<String>,
    /// A string that fails `pattern` but passes it once ASCII-lowercased is stored lowercased (`mention.id`).
    #[serde(default)]
    pub lowercase: bool,
    /// Required only while this other attr of the node is absent or null (`mention.email` without an `id`).
    #[serde(rename = "requiredWithout", default)]
    pub required_without: Option<String>,
    /// Input may carry it, but no write or derive keeps it (`mention.email`: `crate::mentions::normalize_mentions`).
    #[serde(rename = "stripOnWrite", default)]
    pub strip_on_write: bool,
    #[serde(skip)]
    pub regex: Option<regex::Regex>,
}

impl AttrSpec {
    /// What a node missing this attr needs, for messages: "`pageId`", or "`id` or `email`" for a `requiredWithout`.
    pub fn needed(&self) -> String {
        match &self.required_without {
            Some(other) => format!("`{other}` or `{}`", self.name),
            None => format!("`{}`", self.name),
        }
    }
}

/// The one required-attr rule: the first attr of `specs` absent or null in `attrs` that is `required`, or whose
/// `requiredWithout` attr is absent or null too. Every reader, writer and repair asks this through its owner's spec.
fn first_missing<'a>(specs: &'a [AttrSpec], attrs: &Map<String, Value>) -> Option<&'a AttrSpec> {
    let unset = |name: &str| attrs.get(name).is_none_or(Value::is_null);
    specs.iter().find(|a| {
        unset(&a.name) && (a.required || a.required_without.as_deref().is_some_and(unset))
    })
}

impl NodeSpec {
    pub fn is_text(&self) -> bool {
        self.name == "text"
    }

    pub fn is_leaf(&self) -> bool {
        self.content.is_none()
    }

    pub fn attr(&self, name: &str) -> Option<&AttrSpec> {
        self.attrs.iter().find(|a| a.name == name)
    }

    /// The attr that makes `attrs` (a node's attrs, cleaned) incomplete, if any: `validate` refuses such a node,
    /// readers drop a block or read an inline atom as its text.
    pub fn missing_required(&self, attrs: &Map<String, Value>) -> Option<&AttrSpec> {
        first_missing(&self.attrs, attrs)
    }

    /// True when a node of this type can be incomplete (with no attrs set it is): the fast paths skip the rest.
    pub fn has_required(&self) -> bool {
        self.missing_required(&Map::new()).is_some()
    }

    /// True when the content expression admits text or inline nodes.
    pub fn inline_content(&self, schema: &Schema) -> bool {
        self.content.as_ref().is_some_and(|c| {
            c.allowed
                .iter()
                .any(|&t| schema.nodes.get(t).is_some_and(|n| n.inline))
        })
    }

    pub fn allows_mark(&self, mark: usize) -> bool {
        self.marks.as_ref().is_none_or(|m| m.contains(&mark))
    }
}

impl MarkSpec {
    pub fn attr(&self, name: &str) -> Option<&AttrSpec> {
        self.attrs.iter().find(|a| a.name == name)
    }

    /// [`NodeSpec::missing_required`] for a mark's attrs (`link` needs its `href`).
    pub fn missing_required(&self, attrs: &Map<String, Value>) -> Option<&AttrSpec> {
        first_missing(&self.attrs, attrs)
    }
}

#[derive(Deserialize)]
struct RawSchema {
    #[serde(default)]
    version: u64,
    #[serde(rename = "topNode")]
    top_node: String,
    #[serde(default)]
    yjs: Option<RawYjs>,
    nodes: Vec<RawNode>,
    #[serde(default)]
    marks: Vec<RawMark>,
}

#[derive(Deserialize)]
struct RawYjs {
    fragment: String,
}

#[derive(Deserialize)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent flags read from the schema or the writer state, not a state machine"
)]
struct RawNode {
    name: String,
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    marks: Option<String>,
    #[serde(default)]
    inline: bool,
    #[serde(default)]
    atom: bool,
    #[serde(default)]
    code: bool,
    #[serde(rename = "blockId", default)]
    block_id: bool,
    #[serde(default)]
    dom: Option<DomSpec>,
    #[serde(default)]
    attrs: Vec<AttrSpec>,
}

#[derive(Deserialize)]
struct RawMark {
    name: String,
    #[serde(default)]
    excludes: Option<String>,
    #[serde(default)]
    dom: Option<DomSpec>,
    #[serde(default)]
    attrs: Vec<AttrSpec>,
}

impl Schema {
    pub fn parse(src: &str) -> Result<Schema, String> {
        let raw: RawSchema = serde_json::from_str(src).map_err(|e| format!("schema.json: {e}"))?;
        let fragment = raw
            .yjs
            .as_ref()
            .map_or("default", |y| y.fragment.as_str())
            .to_string();
        let mut s = Schema {
            version: raw.version,
            fragment,
            ..Schema::default()
        };
        for n in &raw.nodes {
            s.node_index.insert(n.name.clone(), s.nodes.len());
            s.nodes.push(node_head(n)?);
        }
        for m in &raw.marks {
            s.mark_index.insert(m.name.clone(), s.marks.len());
            let attrs = compile_attrs(&m.attrs)?;
            s.marks.push(MarkSpec {
                name: m.name.clone(),
                attrs,
                excludes: Vec::new(),
                dom: m.dom.clone(),
            });
        }
        s.top = s
            .node_index
            .get(&raw.top_node)
            .copied()
            .ok_or("schema.json: topNode is not a node")?;
        s.link_marks(&raw.marks)?;
        s.link_nodes(&raw.nodes)?;
        Ok(s)
    }

    fn link_marks(&mut self, raw: &[RawMark]) -> Result<(), String> {
        for (i, m) in raw.iter().enumerate() {
            let excludes = match &m.excludes {
                None => vec![i],
                Some(list) => self
                    .mark_list(list)
                    .ok_or_else(|| format!("mark {}: bad excludes", m.name))?,
            };
            if let Some(spec) = self.marks.get_mut(i) {
                spec.excludes = excludes;
            }
        }
        Ok(())
    }

    fn link_nodes(&mut self, raw: &[RawNode]) -> Result<(), String> {
        for (i, n) in raw.iter().enumerate() {
            if let Some(expr) = &n.content {
                let resolve = |name: &str| self.resolve(name);
                let c = ContentExpr::compile(expr, &resolve)
                    .map_err(|e| format!("node {}: {e}", n.name))?;
                if let Some(spec) = self.nodes.get_mut(i) {
                    spec.content = Some(c);
                }
            }
        }
        for (i, n) in raw.iter().enumerate() {
            let marks = self
                .node_marks(i, n.marks.as_deref())
                .ok_or_else(|| format!("node {}: bad marks", n.name))?;
            if let Some(spec) = self.nodes.get_mut(i) {
                spec.marks = marks;
            }
        }
        Ok(())
    }

    #[expect(
        clippy::option_option,
        reason = "three states: no match, a match without a value, a match with one"
    )]
    fn node_marks(&self, i: usize, spec: Option<&str>) -> Option<Option<Vec<usize>>> {
        match spec {
            Some("_") => Some(None),
            Some(list) => self.mark_list(list).map(Some),
            None if self.nodes.get(i).is_some_and(|n| n.inline_content(self)) => Some(None),
            None => Some(Some(Vec::new())),
        }
    }

    /// Resolves a space-separated list of mark names (`_` = all).
    fn mark_list(&self, list: &str) -> Option<Vec<usize>> {
        if list.trim() == "_" {
            return Some((0..self.marks.len()).collect());
        }
        list.split_whitespace()
            .map(|n| self.mark_index.get(n).copied())
            .collect()
    }

    /// A node name or group name → the node types it stands for (schema order).
    pub fn resolve(&self, name: &str) -> Option<Vec<usize>> {
        if let Some(&i) = self.node_index.get(name) {
            return Some(vec![i]);
        }
        let group: Vec<usize> = self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.groups.iter().any(|g| g == name))
            .map(|(i, _)| i)
            .collect();
        if group.is_empty() { None } else { Some(group) }
    }

    pub fn node(&self, name: &str) -> Option<(usize, &NodeSpec)> {
        self.node_index
            .get(name)
            .and_then(|&i| self.nodes.get(i).map(|n| (i, n)))
    }

    /// The name of the top node type.
    pub fn top_name(&self) -> &str {
        self.nodes.get(self.top).map_or("", |n| n.name.as_str())
    }

    pub fn mark(&self, name: &str) -> Option<(usize, &MarkSpec)> {
        self.mark_index
            .get(name)
            .and_then(|&i| self.marks.get(i).map(|m| (i, m)))
    }

    pub fn node_names(&self) -> impl Iterator<Item = &str> {
        self.nodes.iter().map(|n| n.name.as_str())
    }

    pub fn mark_names(&self) -> impl Iterator<Item = &str> {
        self.marks.iter().map(|m| m.name.as_str())
    }

    /// True when node type `name` carries a `blockId`.
    pub fn has_block_id(&self, name: &str) -> bool {
        self.node(name).is_some_and(|(_, n)| n.block_id)
    }
}

fn node_head(n: &RawNode) -> Result<NodeSpec, String> {
    Ok(NodeSpec {
        name: n.name.clone(),
        groups: n
            .group
            .as_deref()
            .unwrap_or("")
            .split_whitespace()
            .map(String::from)
            .collect(),
        content: None,
        inline: n.inline || n.name == "text",
        atom: n.atom,
        code: n.code,
        block_id: n.block_id,
        marks: None,
        attrs: compile_attrs(&n.attrs)?,
        dom: n.dom.clone(),
    })
}

fn compile_attrs(attrs: &[AttrSpec]) -> Result<Vec<AttrSpec>, String> {
    let unknown = |o: &String| !attrs.iter().any(|b| b.name == *o);
    if let Some(a) = attrs
        .iter()
        .find(|a| a.length_equals.as_ref().is_some_and(unknown))
    {
        return Err(format!(
            "attr {}: lengthEquals names no attr of its owner",
            a.name
        ));
    }
    if let Some(a) = attrs.iter().find(|a| {
        a.required_without
            .as_ref()
            .is_some_and(|o| !pairs_with(attrs, a, o))
    }) {
        return Err(format!(
            "attr {}: requiredWithout names no other attr of its owner, or it is required",
            a.name
        ));
    }
    attrs
        .iter()
        .map(|a| {
            let mut a = a.clone();
            if let Some(p) = &a.pattern {
                a.regex = Some(
                    regex::Regex::new(p)
                        .map_err(|e| format!("attr {}: bad pattern: {e}", a.name))?,
                );
            }
            Ok(a)
        })
        .collect()
}

/// `a.requiredWithout = other` is well formed: `other` is one other attr of the same owner and `a` is not `required`.
fn pairs_with(attrs: &[AttrSpec], a: &AttrSpec, other: &str) -> bool {
    !a.required && other != a.name && attrs.iter().any(|b| b.name == other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_schema_loads() {
        assert_eq!(schema_error(), None);
        let s = schema();
        assert_eq!(s.nodes[s.top].name, "doc");
        assert_eq!(s.fragment, "default");
        assert!(s.version >= 1);
        let (_, p) = s.node("paragraph").unwrap_or_else(|| panic!("paragraph"));
        assert!(p.inline_content(s) && p.marks.is_none() && p.block_id);
        let (_, cb) = s.node("codeBlock").unwrap_or_else(|| panic!("codeBlock"));
        assert_eq!(cb.marks, Some(Vec::new()));
        let (bold, _) = s.mark("bold").unwrap_or_else(|| panic!("bold"));
        let (_, code) = s.mark("code").unwrap_or_else(|| panic!("code"));
        assert!(code.excludes.contains(&bold));
        assert_eq!(
            s.resolve("block")
                .map(|v| s.nodes[v[0]].name.clone())
                .as_deref(),
            Some("paragraph")
        );
    }

    #[test]
    fn only_the_link_href_takes_relative_urls() {
        let s = schema();
        let node_urls = s
            .nodes
            .iter()
            .flat_map(|n| n.attrs.iter().map(move |a| (n.name.as_str(), a)));
        let mark_urls = s
            .marks
            .iter()
            .flat_map(|m| m.attrs.iter().map(move |a| (m.name.as_str(), a)));
        let mut relative: Vec<String> = Vec::new();
        for (owner, a) in node_urls
            .chain(mark_urls)
            .filter(|(_, a)| a.kind == AttrType::Url)
        {
            assert!(
                !a.schemes.is_empty() && a.max_length == Some(2048),
                "{owner}.{}",
                a.name
            );
            if a.relative {
                relative.push(format!("{owner}.{}", a.name));
            }
        }
        assert_eq!(relative, ["link.href"]);
        assert!(Schema::parse(SCHEMA_JSON).is_ok_and(|p| p.marks[0].attrs[0].relative));
    }

    #[test]
    fn colwidth_has_one_item_per_spanned_column() {
        for cell in ["tableCell", "tableHeader"] {
            let (_, spec) = schema().node(cell).unwrap_or_else(|| panic!("{cell}"));
            let cw = spec
                .attr("colwidth")
                .unwrap_or_else(|| panic!("{cell}.colwidth"));
            assert_eq!(
                (cw.max_items, cw.length_equals.as_deref()),
                (Some(1000), Some("colspan")),
                "{cell}"
            );
            assert_eq!((cw.min, cw.max), (Some(0.0), Some(10_000.0)), "{cell}");
            assert!(
                spec.attr("colspan").is_some(),
                "{cell}: lengthEquals names an attr of the node"
            );
        }
    }

    #[test]
    fn required_without_names_one_other_attr_of_a_non_required_attr() {
        let one = |email: &str| {
            let attrs = format!(
                r#"[{{"name":"id","type":"string"}},{{"name":"email","type":"string"{email}}}]"#
            );
            let nodes = format!(
                r#"[{{"name":"doc","content":"text*","attrs":[]}},{{"name":"text","attrs":{attrs}}}]"#
            );
            Schema::parse(&format!(r#"{{"topNode":"doc","nodes":{nodes}}}"#)).map(|_| ())
        };
        assert_eq!(one(r#","requiredWithout":"id""#), Ok(()));
        for bad in [
            r#","requiredWithout":"email""#,
            r#","requiredWithout":"name""#,
            r#","requiredWithout":"id email""#,
        ] {
            assert!(
                one(bad).is_err_and(|e| e.contains("requiredWithout")),
                "{bad}"
            );
        }
        assert!(one(r#","requiredWithout":"id","required":true"#).is_err());
        let (_, m) = schema()
            .node("mention")
            .unwrap_or_else(|| panic!("mention"));
        let email = m.attr("email").unwrap_or_else(|| panic!("mention.email"));
        assert_eq!(
            (
                email.required,
                email.required_without.as_deref(),
                email.strip_on_write
            ),
            (false, None, true)
        );
        assert_eq!(email.needed(), "`email`");
    }

    #[test]
    fn missing_required_reads_required_and_required_without() {
        let (_, m) = schema()
            .node("mention")
            .unwrap_or_else(|| panic!("mention"));
        let attrs = |v: Value| v.as_object().cloned().unwrap_or_default();
        let id = "0190a8f2-7c1d-7a3b-9c2e-0123456789ab";
        let missing = |v: Value| m.missing_required(&attrs(v)).map(|a| a.name.clone());
        assert_eq!(
            missing(serde_json::json!({"id": id, "email": "a@x.io"})),
            None
        );
        assert_eq!(missing(serde_json::json!({"id": id, "email": null})), None);
        assert_eq!(missing(serde_json::json!({"email": "a@x.io"})), None);
        assert_eq!(
            missing(serde_json::json!({"id": null, "label": "Ana"})),
            None,
            "label only: an unresolved mention"
        );
        assert!(!m.has_required());
        let (_, p) = schema()
            .node("paragraph")
            .unwrap_or_else(|| panic!("paragraph"));
        assert!(!p.has_required());
        let (_, link) = schema().mark("link").unwrap_or_else(|| panic!("link"));
        assert_eq!(
            link.missing_required(&Map::new()).map(|a| a.name.as_str()),
            Some("href")
        );
    }
}
