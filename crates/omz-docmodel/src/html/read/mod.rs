//! DOM → document nodes: one walk with an inherited context (marks, whitespace, depth) and a `Flow` per container.
//! Handlers come from our vocabulary first (view class or `data-type`), then foreign classes, then the tag.
mod atoms;
mod blocks;
mod flow;
mod foreign;
mod image;
mod lists;
mod own;
mod table;
mod tags;
mod views;
mod word;

use super::arena::{Dom, El, ROOT};
use super::style::{self, Style};
use crate::attrs;
use crate::html::read::flow::Whitespace;
use crate::model::{Mark, Node};
use crate::schema::schema;
use crate::urls;
use crate::validate::{MAX_DEPTH, MAX_NODES, MAX_TEXT};
use flow::Flow;
use serde_json::Map;

flag! {
    /// Who wrote the HTML: our writer, or something pasted.
    enum Origin { Ours, Foreign }
}

/// Deepest node this reader creates: `MAX_DEPTH`, as the writer emits (each container checks room for its leaves).
const LIMIT: usize = MAX_DEPTH;
/// Nodes count double (repair may add a wrapper or filler per node), so the result stays under `MAX_NODES`.
const NODE_BUDGET: usize = MAX_NODES / 3;
const TEXT_BUDGET: usize = MAX_TEXT / 2;

/// The blocks of a parsed page (before repair) and the URLs the read refused.
pub(super) fn read(dom: &Dom) -> (Vec<Node>, Vec<String>) {
    let mut r = Reader {
        dom,
        nodes: 0,
        text: 0,
        refused: Vec::new(),
    };
    let ctx = Ctx {
        marks: Vec::new(),
        preserve: false,
        depth: 2,
        in_textblock: false,
        in_code: false,
    };
    let blocks = r.blocks_of(ROOT, &ctx);
    (blocks, r.refused)
}

struct Reader<'a> {
    dom: &'a Dom,
    nodes: usize,
    text: usize,
    /// URLs refused by the schema's rule, as `ReadNotes` entries (never the URL's path, query or payload).
    refused: Vec<String>,
}

/// What an element passes to its content.
#[derive(Clone)]
struct Ctx {
    marks: Vec<Mark>,
    /// Keep whitespace as typed (our own `os-doc` output, `white-space: pre*`).
    preserve: bool,
    /// Depth of the blocks this context produces (doc = 1).
    depth: usize,
    in_textblock: bool,
    /// Inside a `<code>` element: marker classes there are typed text, not markers.
    in_code: bool,
}

type Handler = fn(&mut Reader<'_>, El<'_>, &Ctx, &mut Flow);

impl Ctx {
    fn deeper(&self, levels: usize) -> Ctx {
        Ctx {
            depth: self.depth + levels,
            in_textblock: false,
            ..self.clone()
        }
    }

    /// True when `levels` more nesting levels below this depth stay within the limit.
    fn room(&self, levels: usize) -> bool {
        self.depth + levels <= LIMIT
    }

    fn has(&self, kind: &str) -> bool {
        self.marks.iter().any(|m| m.kind == kind)
    }

    /// Adds `mark`, replacing marks it excludes (the inner element wins, as in `ProseMirror`).
    fn with_mark(mut self, mark: Mark) -> Ctx {
        self.marks.retain(|old| !conflicts(old, &mark));
        self.marks.push(mark);
        self
    }

    fn without(mut self, kind: &str) -> Ctx {
        self.marks.retain(|m| m.kind != kind);
        self
    }

    fn toggle(self, kind: &str, on: Option<bool>) -> Ctx {
        match on {
            Some(true) => self.with_mark(Mark::new(kind)),
            Some(false) => self.without(kind),
            None => self,
        }
    }
}

impl Reader<'_> {
    fn blocks_of(&mut self, id: usize, ctx: &Ctx) -> Vec<Node> {
        let dom = self.dom;
        self.blocks_of_ids(dom.children(id), ctx)
    }

    fn blocks_of_ids(&mut self, ids: &[usize], ctx: &Ctx) -> Vec<Node> {
        let mut flow = Flow::container();
        for &id in ids {
            self.walk(id, ctx, &mut flow);
        }
        word::group(flow.finish(), ctx.depth)
    }

    /// The blocks of a textblock-like element: inline runs become `template`s (at least one).
    fn textblock_of(&mut self, id: usize, ctx: &Ctx, template: Node) -> Vec<Node> {
        self.nodes += 2;
        let mut inner = Flow::textblock(template);
        self.walk_children(
            id,
            &Ctx {
                in_textblock: true,
                ..ctx.clone()
            },
            &mut inner,
        );
        inner.finish()
    }

    fn walk_children(&mut self, id: usize, ctx: &Ctx, flow: &mut Flow) {
        let dom = self.dom;
        for &c in dom.children(id) {
            self.walk(c, ctx, flow);
        }
    }

    /// True once the node budget is spent: everything after is dropped.
    fn exhausted(&self) -> bool {
        self.nodes >= NODE_BUDGET
    }

    fn walk(&mut self, id: usize, ctx: &Ctx, flow: &mut Flow) {
        let dom = self.dom;
        if self.exhausted() {
            return;
        }
        if let Some(t) = dom.text(id) {
            let t = self.take_text(t);
            flow.text(t, &ctx.marks, Whitespace::from(ctx.preserve));
        } else if let Some(el) = dom.el(id) {
            self.element(el, ctx, flow);
        }
    }

    fn element(&mut self, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
        let st = el.attr("style").map_or_default(style::parse);
        if skipped(el, &st) || (marker(el) && !ctx.in_code) {
            return;
        }
        self.note_link(el);
        let ctx = context(el, &st, ctx.clone());
        handler(el)(self, el, &ctx, flow);
    }

    /// A plain `<a href>` whose URL the link rule refuses: its text stays without the link, the URL is noted.
    fn note_link(&mut self, el: El<'_>) {
        let Some(href) = el
            .attr("href")
            .filter(|_| el.name == "a" && own::kind(el).is_none())
        else {
            return;
        };
        if own::link(href).is_none() {
            self.refuse("link", href);
        }
    }

    /// Notes a URL the read refused for a `link`, `image`, `card` or `embed` (scheme, host and reason only).
    fn refuse(&mut self, what: &str, url: &str) {
        let url = urls::as_written_pasted(url);
        if !url.is_empty() {
            self.refused.push(attrs::refusal(what, url));
        }
    }

    fn node(
        &mut self,
        kind: &str,
        attrs: Map<String, serde_json::Value>,
        content: Vec<Node>,
    ) -> Node {
        self.nodes += 2;
        Node::element(kind, attrs, content)
    }

    /// `t` cut to the remaining text budget.
    fn take_text<'t>(&mut self, t: &'t str) -> &'t str {
        let room = TEXT_BUDGET.saturating_sub(self.text);
        let cut = t.floor_char_boundary(room.min(t.len()));
        self.text += cut;
        self.nodes += 1;
        t.get(..cut).unwrap_or_default()
    }

    /// Descendant text as written (`<br>` = newline, `ProseMirror`'s trailing break = nothing), for code and atoms.
    fn raw_text(&mut self, id: usize) -> String {
        let dom = self.dom;
        let mut out = String::new();
        let mut stack: Vec<usize> = dom.children(id).iter().rev().copied().collect();
        while let Some(n) = stack.pop() {
            match (dom.text(n), dom.el(n)) {
                (Some(t), _) => out.push_str(t),
                (_, Some(e)) if e.name == "br" => {
                    out.push_str(if trailing_break(e) { "" } else { "\n" });
                }
                _ => stack.extend(dom.children(n).iter().rev()),
            }
        }
        self.take_text(&out).to_string()
    }
}

fn conflicts(a: &Mark, b: &Mark) -> bool {
    let s = schema();
    match (s.mark(&a.kind), s.mark(&b.kind)) {
        (Some((ai, aspec)), Some((bi, bspec))) => {
            aspec.excludes.contains(&bi) || bspec.excludes.contains(&ai)
        }
        _ => a.kind == b.kind,
    }
}

/// Decorations of our own output (glyphs, view chrome), Word's typed list bullets and form inputs.
fn skipped(el: El<'_>, st: &Style) -> bool {
    let glyph = |c: &str| c.starts_with("os-") && c.ends_with("-glyph");
    el.name == "input" || st.mso_ignore || el.classes().any(glyph) || views::is_decoration(el)
}

/// A render marker (`.os-unknown` placeholder, `.os-cut` line) stands for content that stays in Yjs: it reads as
/// nothing, so writing rendered HTML back never inserts its sentence. Code (`pre`, `code`) keeps it as text.
fn marker(el: El<'_>) -> bool {
    el.classes().any(|c| c == "os-unknown" || c == "os-cut")
}

/// `ProseMirror`'s `<br class="ProseMirror-trailingBreak">`: in a flow it stands in for a browser's last `<br>`.
fn trailing_break(el: El<'_>) -> bool {
    el.has_class("ProseMirror-trailingBreak")
}

fn context(el: El<'_>, st: &Style, ctx: Ctx) -> Ctx {
    let mut c = match own::tag_mark(el) {
        Some(m) => ctx.with_mark(m),
        None => ctx,
    };
    c = c.toggle("bold", st.bold).toggle("italic", st.italic);
    if st.underline && !c.has("link") {
        c = c.with_mark(Mark::new("underline"));
    }
    if st.strike {
        c = c.with_mark(Mark::new("strike"));
    }
    if let Some(kind) = st.script {
        c = c.with_mark(Mark::new(kind));
    }
    c.preserve = st.preserve.unwrap_or(c.preserve) || el.has_class("os-doc");
    c.in_code = c.in_code || el.name == "code";
    c
}

fn handler(el: El<'_>) -> Handler {
    own::handler(el)
        .or_else(|| foreign::handler(el))
        .unwrap_or_else(|| tags::by_tag(el.name))
}

/// Unwraps an inline-level element: its content joins the current run.
fn inline(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    r.walk_children(el.id, ctx, flow);
}

/// Unwraps a block-level element: its content starts and ends a line.
fn block(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    flow.flush();
    r.walk_children(el.id, ctx, flow);
    flow.flush();
}

fn skip(_: &mut Reader<'_>, _: El<'_>, _: &Ctx, _: &mut Flow) {}

fn hard_break(r: &mut Reader<'_>, _: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let mut br = r.node("hardBreak", Map::new(), Vec::new());
    br.marks.clone_from(&ctx.marks);
    flow.inline(br);
}

/// A container node holding the blocks of `ids`, or the bare blocks when nesting is too deep.
fn container(r: &mut Reader<'_>, ids: &[usize], ctx: &Ctx, flow: &mut Flow, node: Node) {
    if !ctx.room(2) {
        flow.flush();
        r.blocks_of_ids(ids, ctx)
            .into_iter()
            .for_each(|b| flow.block(b));
        return;
    }
    let mut node = node;
    node.content = r.blocks_of_ids(ids, &ctx.deeper(1));
    r.nodes += 2;
    flow.block(node);
}
