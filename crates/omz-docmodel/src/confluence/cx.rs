// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Conversion state (notes, refs, anchors, deterministic block ids) and the flow context passed down the tree.
use super::dom::Dom;
use super::numbers::Numbers;
use super::rendered::Rendered;
use super::{ConfluenceCtx, ImportNote, NoteKind, RefKind, SourceAnchor, SourceExcerpt, SourceRef};
use crate::ids;
use crate::model::{Mark, Node};
use crate::schema::schema;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::mem;

/// Output nesting levels before content is flattened to text (validate allows 48 with the doc and text).
pub(super) const OUT_MAX: usize = 36;
/// Recursion levels before content is flattened to text (keeps the stack small on hostile nesting).
pub(super) const REC_MAX: usize = 64;

/// What converting one element yields: inline content, a block, or a position marker for anchors/excerpts.
#[derive(Debug)]
pub(super) enum Item {
    Inline(Node),
    Block(Node),
    Target(Target),
}

/// A named position that binds to the block holding it (or the next block).
#[derive(Debug)]
pub(super) enum Target {
    Anchor(String),
    Excerpt(Option<String>),
}

/// Flow context: active marks, output depth, recursion depth, whether blocks land directly in `doc`, inline mode.
#[derive(Clone, Debug, Default)]
pub(super) struct Fl {
    pub marks: Vec<Mark>,
    pub out: usize,
    pub rec: usize,
    pub at_doc: bool,
    pub inline: bool,
}

impl Fl {
    pub(super) fn doc() -> Fl {
        Fl {
            at_doc: true,
            ..Fl::default()
        }
    }

    /// A container adding `levels` output levels: marks reset, block context, no longer directly in `doc`.
    pub(super) fn nest(&self, levels: usize) -> Fl {
        Fl {
            marks: Vec::new(),
            out: self.out + levels,
            rec: self.rec,
            at_doc: false,
            inline: false,
        }
    }

    /// The inside of a paragraph or heading.
    pub(super) fn text(&self) -> Fl {
        Fl {
            out: self.out + 1,
            inline: true,
            ..self.clone()
        }
    }

    pub(super) fn deeper(&self) -> Fl {
        Fl {
            rec: self.rec + 1,
            ..self.clone()
        }
    }

    pub(super) fn too_deep(&self) -> bool {
        self.out >= OUT_MAX || self.rec >= REC_MAX
    }

    pub(super) fn with_mark(&self, m: Mark) -> Fl {
        Fl {
            marks: add_mark(&self.marks, m),
            ..self.clone()
        }
    }
}

/// The inner mark wins a conflict (sub inside sup), except that nothing overrides an enclosing `code`.
fn add_mark(marks: &[Mark], m: Mark) -> Vec<Mark> {
    let mut out: Vec<Mark> = marks.iter().filter(|o| o.kind != m.kind).cloned().collect();
    if out
        .iter()
        .any(|o| o.kind == "code" && excludes(&o.kind, &m.kind))
    {
        return out;
    }
    out.retain(|o| !excludes(&m.kind, &o.kind) && !excludes(&o.kind, &m.kind));
    out.push(m);
    out
}

fn excludes(a: &str, b: &str) -> bool {
    let s = schema();
    let (Some((_, spec)), Some((bi, _))) = (s.mark(a), s.mark(b)) else {
        return false;
    };
    spec.excludes.contains(&bi)
}

pub(super) struct Cx<'a> {
    /// The document being walked: the storage body, or for a while the page view or an HTML parameter.
    pub dom: &'a Dom,
    pub ctx: &'a ConfluenceCtx,
    pub rendered: &'a Rendered,
    /// `dom` is the page's rendered view (`in_dom`): links to people and controls follow the view's markup.
    pub in_view: bool,
    pub numbers: Numbers,
    pub notes: Vec<ImportNote>,
    pub refs: Vec<SourceRef>,
    pub anchors: Vec<SourceAnchor>,
    pub excerpts: Vec<SourceExcerpt>,
    /// Anchors that found no block in their container body; the nearest enclosing block claims them.
    pub orphans: Vec<Target>,
    /// Page width hint from layout breakouts: 0 default, 1 wide, 2 full.
    pub width: u8,
    seed: u64,
    counter: u32,
    used: HashSet<String>,
    once: HashSet<(NoteKind, String)>,
}

flag! {
    /// Which parsed document is the current one.
    pub(super) enum Document { PageView, Parameter }
}

impl<'a> Cx<'a> {
    pub(super) fn new(dom: &'a Dom, ctx: &'a ConfluenceCtx, rendered: &'a Rendered) -> Cx<'a> {
        let seed = fnv(ctx.content_id.as_bytes());
        let mut cx = Cx {
            dom,
            ctx,
            rendered,
            in_view: false,
            numbers: Numbers::default(),
            notes: Vec::new(),
            refs: Vec::new(),
            anchors: Vec::new(),
            excerpts: Vec::new(),
            orphans: Vec::new(),
            width: 0,
            seed,
            counter: 0,
            used: HashSet::new(),
            once: HashSet::new(),
        };
        cx.numbers = super::numbers::scan(&cx);
        cx
    }

    /// Runs `f` with another parsed document as `dom` (the page view, an HTML parameter), then restores it.
    pub(super) fn in_dom<T>(
        &mut self,
        dom: &'a Dom,
        view: Document,
        f: impl FnOnce(&mut Self) -> T,
    ) -> T {
        let saved = (
            mem::replace(&mut self.dom, dom),
            mem::replace(&mut self.in_view, view == Document::PageView),
        );
        let out = f(self);
        (self.dom, self.in_view) = saved;
        out
    }

    pub(super) fn note(&mut self, kind: NoteKind, name: &str, detail: &str) {
        let name = safe_token(name, 64).unwrap_or_else(|| "unnamed".into());
        self.notes.push(ImportNote {
            kind,
            name,
            detail: detail.to_string(),
            block_id: None,
        });
    }

    /// Adds the note unless one with the same kind and name exists (page-wide conditions).
    pub(super) fn note_once(&mut self, kind: NoteKind, name: &str, detail: &str) {
        if self.once.insert((kind, name.to_string())) {
            self.note(kind, name, detail);
        }
    }

    pub(super) fn lossy(&mut self, name: &str, detail: &str) {
        self.note(NoteKind::Lossy, name, detail);
    }

    pub(super) fn invalid(&mut self, name: &str, detail: &str) {
        self.note_once(NoteKind::Invalid, name, detail);
    }

    /// Registers a reference and returns its (provisional) placeholder; `finish` renumbers in document order.
    pub(super) fn add_ref(
        &mut self,
        kind: RefKind,
        node: &str,
        attr: &str,
        text: Option<String>,
    ) -> String {
        let placeholder = super::resolve::format_ph(super::resolve::ph_kind(node), self.refs.len());
        let text = text.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        let r = SourceRef {
            placeholder: placeholder.clone(),
            kind,
            node: node.into(),
            attr: attr.into(),
            block_id: None,
            text,
        };
        self.refs.push(r);
        placeholder
    }

    /// The node's block id, assigning a deterministic one first when it has none.
    pub(super) fn ensure_id(&mut self, node: &mut Node) -> String {
        if let Some(id) = node.block_id() {
            return id.to_string();
        }
        let id = self.fresh_id();
        node.attrs
            .insert("blockId".into(), Value::String(id.clone()));
        id
    }

    fn fresh_id(&mut self) -> String {
        loop {
            self.counter = self.counter.wrapping_add(1);
            let id = ids::derived_block_id(self.seed, self.counter);
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }

    /// Binds an `anchor` macro (deep link `#b-<id>`) or an excerpt start to a block.
    pub(super) fn bind(&mut self, target: Target, block_id: &str) {
        match target {
            Target::Anchor(name) => self.anchors.push(SourceAnchor {
                name,
                block_id: block_id.into(),
                heading: false,
            }),
            Target::Excerpt(name) => self.excerpts.push(SourceExcerpt {
                name,
                block_id: block_id.into(),
            }),
        }
    }

    /// A heading's own anchor (deep link `#h-<id>`).
    pub(super) fn heading_anchor(&mut self, name: String, block_id: &str) {
        self.anchors.push(SourceAnchor {
            name,
            block_id: block_id.into(),
            heading: true,
        });
    }

    /// Gives the anchors that found no block inside this container's body to the container itself.
    pub(super) fn claim(&mut self, node: &mut Node) {
        if self.orphans.is_empty() || !schema().has_block_id(&node.kind) {
            return;
        }
        let id = self.ensure_id(node);
        for t in mem::take(&mut self.orphans) {
            self.bind(t, &id);
        }
    }

    /// A container block (at least one child) that claims the loose anchors of its body.
    pub(super) fn container(
        &mut self,
        kind: &str,
        attrs: &[(&str, Value)],
        blocks: Vec<Node>,
    ) -> Node {
        let mut n = node(kind, attrs, super::textblocks::non_empty(blocks));
        self.claim(&mut n);
        n
    }
}

/// `value` when it is a plain identifier-like token (safe to put in a report), else `None`.
pub(super) fn safe_token(value: &str, max: usize) -> Option<String> {
    let ok = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '#' | '-');
    (!value.is_empty() && value.len() <= max && value.chars().all(ok)).then(|| value.to_string())
}

fn fnv(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// Builds an element node from `(attr, value)` pairs.
pub(super) fn node(kind: &str, attrs: &[(&str, Value)], content: Vec<Node>) -> Node {
    let map: Map<String, Value> = attrs
        .iter()
        .map(|(k, v)| ((*k).to_string(), v.clone()))
        .collect();
    Node::element(kind, map, content)
}

/// An inline atom carrying the active marks.
pub(super) fn atom(kind: &str, attrs: &[(&str, Value)], fl: &Fl) -> Node {
    let mut n = node(kind, attrs, Vec::new());
    n.marks.clone_from(&fl.marks);
    n
}

pub(super) fn text(s: &str, fl: &Fl) -> Item {
    Item::Inline(Node::text(s, fl.marks.clone()))
}

pub(super) fn para(content: Vec<Node>) -> Node {
    Node::element("paragraph", Map::new(), content)
}

/// `s` cut to at most `max` UTF-16 units (the schema's `maxLength` unit), at a character boundary.
pub(super) fn cut16(s: &str, max: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        out.push(c);
    }
    out
}

pub(super) fn opt_str(s: Option<String>) -> Value {
    s.filter(|v| !v.is_empty())
        .map_or(Value::Null, Value::String)
}
