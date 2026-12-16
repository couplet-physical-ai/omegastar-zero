// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Placeholders: their formats, where they live, `resolve_refs` (importer pass 2) and `has_placeholders`.
use super::cx::node;
use super::{Resolution, ResolveError, SourceRef};
use crate::attrs::{Check, check_given};
use crate::mentions;
use crate::model::{Doc, Mark, Node};
use crate::repair;
use crate::repair::NewIds;
use crate::schema::{AttrSpec, schema};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::mem;

const UUID_PREFIX: &str = "00000000-0000-8000-8000-";
const EMAIL_PREFIX: &str = "cfref-";
const EMAIL_SUFFIX: &str = "@unresolved.invalid";
const HREF_PREFIX: &str = "https://unresolved.invalid/";
const HREF_REF: &str = "https://unresolved.invalid/cfref/";

/// Node attrs that hold placeholders (link marks hold them in `href`).
const PH_ATTRS: &[(&str, &str)] = &[
    ("pageLink", "pageId"),
    ("include", "pageId"),
    ("childPages", "pageId"),
    ("image", "attachmentId"),
    ("image", "blobId"),
    ("file", "attachmentId"),
    ("file", "blobId"),
    ("mention", "id"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PhKind {
    Uuid,
    Email,
    Href,
}

pub(super) fn ph_kind(node: &str) -> PhKind {
    match node {
        "link" => PhKind::Href,
        _ => PhKind::Uuid,
    }
}

pub(super) fn format_ph(kind: PhKind, n: usize) -> String {
    match kind {
        PhKind::Uuid => format!("{UUID_PREFIX}{n:012x}"),
        PhKind::Email => format!("{EMAIL_PREFIX}{n}{EMAIL_SUFFIX}"),
        PhKind::Href => format!("{HREF_REF}{n}"),
    }
}

pub(super) fn parse_ph(s: &str) -> Option<(PhKind, usize)> {
    if let Some(hex) = s.strip_prefix(UUID_PREFIX).filter(|h| h.len() == 12) {
        return usize::from_str_radix(hex, 16)
            .ok()
            .map(|n| (PhKind::Uuid, n));
    }
    if let Some(n) = s
        .strip_prefix(EMAIL_PREFIX)
        .and_then(|r| r.strip_suffix(EMAIL_SUFFIX))
    {
        return n.parse().ok().map(|n| (PhKind::Email, n));
    }
    s.strip_prefix(HREF_REF)
        .and_then(|n| n.parse().ok())
        .map(|n| (PhKind::Href, n))
}

pub(crate) fn is_placeholder(s: &str) -> bool {
    s.starts_with(UUID_PREFIX) || s.ends_with(EMAIL_SUFFIX) || s.starts_with(HREF_PREFIX)
}

/// Calls `f` on every placeholder-carrying attr value in `node` and below (document order).
pub(super) fn visit_ph(node: &mut Node, f: &mut dyn FnMut(&mut String)) {
    for (kind, attr) in PH_ATTRS {
        if node.kind == *kind
            && let Some(Value::String(s)) = node.attrs.get_mut(*attr)
        {
            f(s);
        }
    }
    for m in node.marks.iter_mut().filter(|m| m.kind == "link") {
        if let Some(Value::String(s)) = m.attrs.get_mut("href") {
            f(s);
        }
    }
    for c in &mut node.content {
        visit_ph(c, f);
    }
}

/// True while any placeholder is left in a slot that can hold one (uuid ids, link href).
pub fn has_placeholders(doc: &Doc) -> bool {
    fn any(n: &Node) -> bool {
        let slots = PH_ATTRS
            .iter()
            .filter(|(k, _)| *k == n.kind)
            .filter_map(|(_, a)| n.attr_str(a));
        let hrefs = n
            .marks
            .iter()
            .filter(|m| m.kind == "link")
            .filter_map(|m| m.attrs.get("href")?.as_str());
        slots.chain(hrefs).any(is_placeholder) || n.content.iter().any(any)
    }
    any(doc.root())
}

/// Applies `f`'s decision to every placeholder (one walk), drops `stripOnWrite` attrs (a `Set` mention email), then
/// repairs with deterministic ids. Fails, writing nothing, on the first value the schema refuses.
pub fn resolve_refs(
    doc: &Doc,
    refs: &[SourceRef],
    f: impl Fn(&SourceRef) -> Resolution,
) -> Result<Doc, ResolveError> {
    let by_ph: HashMap<&str, usize> = refs
        .iter()
        .enumerate()
        .map(|(i, r)| (r.placeholder.as_str(), i))
        .collect();
    let mut r = Resolver {
        refs,
        by_ph,
        f: &f,
        cache: vec![None; refs.len()],
        error: None,
        current: None,
    };
    let mut root = doc.root().clone();
    root.content = r.nodes(mem::take(&mut root.content));
    if let Some(e) = r.error {
        Err(e)
    } else {
        mentions::strip_attrs(&mut root);
        Ok(repair::repair_with(root, NewIds::Deterministic))
    }
}

struct Resolver<'a, F> {
    refs: &'a [SourceRef],
    by_ph: HashMap<&'a str, usize>,
    f: &'a F,
    cache: Vec<Option<Resolution>>,
    error: Option<ResolveError>,
    /// The ref being applied, for error reports.
    current: Option<usize>,
}

impl<F: Fn(&SourceRef) -> Resolution> Resolver<'_, F> {
    fn resolution(&mut self, ph: &str) -> Option<Resolution> {
        let i = *self.by_ph.get(ph)?;
        let r = self.refs.get(i)?;
        let slot = self.cache.get_mut(i)?;
        self.current = Some(i);
        Some(slot.get_or_insert_with(|| (self.f)(r)).clone())
    }

    /// Records the first refusal against the ref being applied.
    fn refuse(&mut self, refused: Option<(String, String)>) {
        let (Some((attr, reason)), None, Some(i)) = (refused, &self.error, self.current) else {
            return;
        };
        let placeholder = self.refs.get(i).map_or_default(|r| r.placeholder.clone());
        self.error = Some(ResolveError {
            index: i,
            placeholder,
            attr,
            reason,
        });
    }

    fn nodes(&mut self, nodes: Vec<Node>) -> Vec<Node> {
        nodes.into_iter().flat_map(|n| self.node(n)).collect()
    }

    fn node(&mut self, mut n: Node) -> Vec<Node> {
        n.content = self.nodes(mem::take(&mut n.content));
        n.marks = mem::take(&mut n.marks)
            .into_iter()
            .filter_map(|m| self.mark(m))
            .collect();
        let ph = PH_ATTRS
            .iter()
            .filter(|(k, _)| *k == n.kind)
            .find_map(|(_, a)| n.attr_str(a).map(String::from));
        let Some(res) = ph.and_then(|p| self.resolution(&p)) else {
            return vec![n];
        };
        let (out, refused) = apply(n, res);
        self.refuse(refused);
        out
    }

    fn mark(&mut self, mut m: Mark) -> Option<Mark> {
        let href = m
            .attrs
            .get("href")
            .and_then(Value::as_str)
            .filter(|_| m.kind == "link")
            .map(String::from);
        let Some(res) = href.and_then(|h| self.resolution(&h)) else {
            return Some(m);
        };
        let refused = match res {
            Resolution::Keep => None,
            Resolution::Set(map) => set_mark_attrs(&mut m, map),
            Resolution::ReplaceWithLink { href, .. } => set_mark_attrs(
                &mut m,
                Map::from_iter([("href".into(), Value::String(href))]),
            ),
            Resolution::ReplaceWithText(_)
            | Resolution::ReplaceWithParagraph(_)
            | Resolution::ReplaceWithPageLink { .. } => return None,
        };
        self.refuse(refused);
        Some(m)
    }
}

/// A value the schema refused, as `(attr, reason)`: the caller fails the whole resolution.
type Refused = Option<(String, String)>;

/// Merges the given values into node `n`'s attrs: refused on the first value the schema refuses, an unknown attr,
/// or when the node is left without a required attr (`NodeSpec::missing_required`).
fn set_node_attrs(n: &mut Node, given: Map<String, Value>) -> Refused {
    let Some((_, spec)) = schema().node(&n.kind) else {
        return set_attrs(&mut n.attrs, &[], given);
    };
    set_attrs(&mut n.attrs, &spec.attrs, given)
        .or_else(|| spec.missing_required(&n.attrs).map(incomplete))
}

/// [`set_node_attrs`] for a mark (a link needs its `href`).
fn set_mark_attrs(m: &mut Mark, given: Map<String, Value>) -> Refused {
    let Some((_, spec)) = schema().mark(&m.kind) else {
        return set_attrs(&mut m.attrs, &[], given);
    };
    set_attrs(&mut m.attrs, &spec.attrs, given)
        .or_else(|| spec.missing_required(&m.attrs).map(incomplete))
}

fn incomplete(a: &AttrSpec) -> (String, String) {
    (
        a.name.clone(),
        format!("required: needs a valid {}", a.needed()),
    )
}

/// Merges the given values, each in its stored form; the first one the schema refuses (or an unknown attr) is
/// returned as `(attr, reason)`.
fn set_attrs(
    attrs: &mut Map<String, Value>,
    specs: &[AttrSpec],
    given: Map<String, Value>,
) -> Refused {
    for (k, v) in given {
        let Some(spec) = specs.iter().find(|s| s.name == k) else {
            return Some((k, "no such attr".into()));
        };
        match check_given(spec, v) {
            Check::Ok(v) | Check::Sanitized(v) => {
                attrs.insert(k, v);
            }
            Check::Bad(why) => return Some((k, why)),
        }
    }
    None
}

fn is_inline(kind: &str) -> bool {
    schema().node(kind).is_some_and(|(_, s)| s.inline)
}

type Applied = (Vec<Node>, Refused);

fn apply(mut n: Node, res: Resolution) -> Applied {
    let inline = is_inline(&n.kind);
    match res {
        Resolution::Keep => (vec![n], None),
        Resolution::Set(map) => {
            let refused = set_node_attrs(&mut n, map);
            (vec![n], refused)
        }
        Resolution::ReplaceWithLink { href, text } => {
            let mut marks = if inline { n.marks.clone() } else { Vec::new() };
            marks.push(super::links::link_mark(&href));
            (
                replace(&n, Level::from(inline), Node::text(&text, marks)),
                None,
            )
        }
        Resolution::ReplaceWithText(t) | Resolution::ReplaceWithParagraph(t) => {
            let marks = if inline { n.marks.clone() } else { Vec::new() };
            (
                replace(&n, Level::from(inline), Node::text(&t, marks)),
                None,
            )
        }
        Resolution::ReplaceWithPageLink {
            page_id,
            target_block_id,
        } => page_link(&n, Level::from(inline), page_id, target_block_id),
    }
}

flag! {
    /// Where a node sits.
    enum Level { Inline, Block }
}

/// The `pageLink` that stands in for an include whose excerpt is missing (amendment 6).
fn page_link(n: &Node, inline: Level, page_id: String, target: Option<String>) -> Applied {
    let mut link = node("pageLink", &[], Vec::new());
    let given = Map::from_iter([
        ("pageId".to_string(), Value::String(page_id)),
        (
            "targetBlockId".to_string(),
            target.map_or(Value::Null, Value::String),
        ),
    ]);
    let refused = set_node_attrs(&mut link, given);
    if refused.is_some() || inline == Level::Inline {
        return (vec![link], refused);
    }
    let id = n.attrs.get("blockId").cloned().unwrap_or(Value::Null);
    (
        vec![node("paragraph", &[("blockId", id)], vec![link])],
        None,
    )
}

/// An inline atom becomes `text` (nothing when empty); a block becomes a paragraph keeping its block id.
fn replace(n: &Node, inline: Level, text: Node) -> Vec<Node> {
    let content = if text.text.as_deref().is_some_and(|t| !t.is_empty()) {
        vec![text]
    } else {
        Vec::new()
    };
    if inline == Level::Inline {
        return content;
    }
    let id = n.attrs.get("blockId").cloned().unwrap_or(Value::Null);
    vec![node("paragraph", &[("blockId", id)], content)]
}
