//! The walk: element dispatch, text, and grouping of mixed inline/block items into blocks.
use super::cx::{Cx, Fl, Item, Target, para};
use super::dom::Kid;
use crate::model::Mark;
use crate::model::Node;
use std::mem;
use std::ops;

pub(super) type Handler = fn(&mut Cx<'_>, usize, &Fl) -> Vec<Item>;

/// Elements dropped with everything inside them.
const DROP: &[&str] = &[
    "script",
    "style",
    "template",
    "head",
    "title",
    "meta",
    "link",
    "noscript",
    "object",
    "svg",
    "ac:placeholder",
    "ac:parameter",
    "ac:default-parameter",
    "ac:task-id",
    "ac:task-uuid",
    "ac:task-status",
    "ac:adf-attribute",
    "ac:adf-mark",
    "colgroup",
    "col",
    "input",
    "button",
    "select",
];

/// Top-level DOM child spans: the notes it produced and the items it produced.
pub(super) type Spans = Vec<(ops::Range<usize>, ops::Range<usize>)>;

/// Where a grouping happens, which decides where an anchor macro outside any text binds.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    /// Inside a paragraph/heading: everything binds to the textblock.
    Text,
    /// A container body: loose anchors go to the container (`Cx::claim`).
    Container,
    /// The document: loose anchors bind to the next block.
    Doc,
}

impl Cx<'_> {
    /// The document's top-level blocks, plus, per top-level source element, which notes and items it made.
    pub(super) fn doc_blocks(&mut self) -> (Vec<(Node, usize)>, Spans) {
        let dom = self.dom;
        let fl = Fl::doc();
        let mut items = Vec::new();
        let mut spans = Spans::new();
        for kid in dom.kids(0) {
            let (n0, i0) = (self.notes.len(), items.len());
            self.kid(kid, &fl, &mut items);
            spans.push((n0..self.notes.len(), i0..items.len()));
        }
        (
            self.group_mapped(items, &para(Vec::new()), Mode::Doc).0,
            spans,
        )
    }

    /// All children of `el` as items.
    pub(super) fn items(&mut self, el: usize, fl: &Fl) -> Vec<Item> {
        let dom = self.dom;
        let mut out = Vec::new();
        for kid in dom.kids(el) {
            self.kid(kid, fl, &mut out);
        }
        out
    }

    fn kid(&mut self, kid: &Kid, fl: &Fl, out: &mut Vec<Item>) {
        match kid {
            Kid::Text(t) => push_text(out, t, fl),
            Kid::El(i) => out.extend(self.element(*i, fl)),
        }
    }

    pub(super) fn element(&mut self, el: usize, fl: &Fl) -> Vec<Item> {
        if fl.too_deep() {
            return self.flat(el, fl);
        }
        let fl = fl.deeper();
        if self.in_view
            && let Some(out) = super::rendered::view_element(self, el, &fl)
        {
            return out;
        }
        let name = self.dom.name(el);
        if let Some(h) = super::tables::element_handler(name) {
            return h(self, el, &fl);
        }
        if let Some(kind) = super::tables::mark_tag(name) {
            return self.items(el, &fl.with_mark(Mark::new(kind)));
        }
        if DROP.contains(&name) || name.starts_with("ri:") {
            return Vec::new();
        }
        self.items(el, &fl)
    }

    /// Content too deep to keep its structure: its text only, once noted.
    pub(super) fn flat(&mut self, el: usize, fl: &Fl) -> Vec<Item> {
        self.invalid("depth", "content nested too deeply was flattened to text");
        let t = collapse(&self.dom.text(el));
        let mut out = Vec::new();
        if !t.trim().is_empty() {
            out.push(Item::Inline(Node::text(&t, Vec::new())));
        }
        if !fl.inline {
            return self
                .group(out, &para(Vec::new()))
                .into_iter()
                .map(Item::Block)
                .collect();
        }
        out
    }

    /// Children of a container as blocks (inline runs wrapped in paragraphs).
    pub(super) fn blocks_of(&mut self, el: usize, fl: &Fl) -> Vec<Node> {
        let items = self.items(el, fl);
        self.group(items, &para(Vec::new()))
    }

    /// Container grouping: anchors that found no block wait in `orphans` for the container's `claim`.
    pub(super) fn group(&mut self, items: Vec<Item>, proto: &Node) -> Vec<Node> {
        let (blocks, left) = self.group_mapped(items, proto, Mode::Container);
        self.orphans.extend(left);
        blocks.into_iter().map(|(n, _)| n).collect()
    }

    /// Textblock grouping; targets that found no block are returned to the caller.
    pub(super) fn group_text(
        &mut self,
        items: Vec<Item>,
        proto: &Node,
    ) -> (Vec<Node>, Vec<Target>) {
        let (blocks, left) = self.group_mapped(items, proto, Mode::Text);
        (blocks.into_iter().map(|(n, _)| n).collect(), left)
    }

    /// Groups items into blocks (each with the index of its first item) and returns the unbound targets.
    fn group_mapped(
        &mut self,
        items: Vec<Item>,
        proto: &Node,
        mode: Mode,
    ) -> (Vec<(Node, usize)>, Vec<Target>) {
        let mut g = Grouper::default();
        for (i, it) in items.into_iter().enumerate() {
            match it {
                Item::Inline(n) => g.inline(n, i),
                Item::Target(t) => self.target(&mut g, t, mode),
                Item::Block(b) => {
                    self.flush(&mut g, proto, mode);
                    self.push_block(&mut g, b, i);
                }
            }
        }
        self.flush(&mut g, proto, mode);
        let left = self.leftover(&mut g);
        (g.out, left)
    }

    /// A target inside a line of text binds to its paragraph; a loose anchor in a container to the container.
    fn target(&mut self, g: &mut Grouper, t: Target, mode: Mode) {
        if !g.run.is_empty() {
            g.in_run.push(t);
        } else if mode == Mode::Container && matches!(t, Target::Anchor(_)) {
            self.orphans.push(t);
        } else {
            g.pending.push(t);
        }
    }

    fn flush(&mut self, g: &mut Grouper, proto: &Node, mode: Mode) {
        let run = clean_run(mem::take(&mut g.run));
        let in_run = mem::take(&mut g.in_run);
        if !visible(&run) {
            for t in in_run.into_iter() {
                self.target(g, t, mode);
            }
            return;
        }
        let mut block = proto.clone();
        block.content = run;
        g.pending.extend(in_run);
        let at = g.run_at;
        self.push_block(g, block, at);
    }

    fn push_block(&mut self, g: &mut Grouper, mut block: Node, at: usize) {
        if !g.pending.is_empty() {
            let id = self.ensure_id(&mut block);
            for t in mem::take(&mut g.pending) {
                self.bind(t, &id);
            }
        }
        g.out.push((block, at));
    }

    /// Targets after the last block bind to it; with no block at all they go back to the caller.
    fn leftover(&mut self, g: &mut Grouper) -> Vec<Target> {
        let pending = mem::take(&mut g.pending);
        let Some((last, _)) = g.out.last_mut().filter(|_| !pending.is_empty()) else {
            return pending;
        };
        let id = self.ensure_id(last);
        for t in pending {
            self.bind(t, &id);
        }
        Vec::new()
    }
}

#[derive(Default)]
struct Grouper {
    out: Vec<(Node, usize)>,
    run: Vec<Node>,
    run_at: usize,
    /// Targets waiting for the next block.
    pending: Vec<Target>,
    /// Targets inside the current run of inline content.
    in_run: Vec<Target>,
}

impl Grouper {
    fn inline(&mut self, n: Node, i: usize) {
        if self.run.is_empty() {
            self.run_at = i;
        }
        self.run.push(n);
    }
}

/// HTML whitespace collapsing (ASCII whitespace only; `&nbsp;` stays).
pub(super) fn collapse(t: &str) -> String {
    let mut out = String::with_capacity(t.len());
    let mut space = false;
    for c in t.chars() {
        if matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c') {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

fn push_text(out: &mut Vec<Item>, t: &str, fl: &Fl) {
    let s = collapse(t);
    if !s.is_empty() {
        out.push(Item::Inline(Node::text(&s, fl.marks.clone())));
    }
}

/// Trims a paragraph's edges and the doubled spaces between text nodes and around hard breaks.
pub(super) fn clean_run(run: Vec<Node>) -> Vec<Node> {
    let mut out: Vec<Node> = Vec::with_capacity(run.len());
    let mut space = true;
    for mut n in run {
        if n.is_text() {
            let t = n.text.take().unwrap_or_default();
            let t = if space {
                t.trim_start_matches(' ').to_string()
            } else {
                t
            };
            space = t.ends_with(' ') || (space && t.is_empty());
            n.text = Some(t);
        } else {
            if n.kind == "hardBreak" {
                trim_last(&mut out);
            }
            space = n.kind == "hardBreak";
        }
        out.push(n);
    }
    trim_last(&mut out);
    out.retain(|n| !n.is_text() || n.text.as_deref().is_some_and(|t| !t.is_empty()));
    out
}

fn trim_last(out: &mut [Node]) {
    if let Some(t) = out
        .last_mut()
        .filter(|n| n.is_text())
        .and_then(|n| n.text.as_mut())
    {
        let keep = t.trim_end_matches(' ').len();
        t.truncate(keep);
    }
}

/// True when the run shows something: non-blank text or an inline atom other than a hard break.
pub(super) fn visible(run: &[Node]) -> bool {
    run.iter().any(|n| match n.kind.as_str() {
        "text" => n.text.as_deref().is_some_and(|t| !t.trim().is_empty()),
        "hardBreak" => false,
        _ => true,
    })
}
