// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Finishing blocks and containers: textblocks, code, directive fences, block-id comments and the frame stack.
use super::super::scan::Kind;
use super::super::syntax::Carrier;
use super::inline::TextKind;
use super::{Builder, Frame, FrameKind, blocks, budget, nodes};
use crate::markdown::read::Nesting;
use crate::markdown::read::blocks::CellKind;
use crate::markdown::read::blocks::Nbsp;
use crate::model::Node;
use crate::render::marker;
use crate::validate::MAX_DEPTH;
use pulldown_cmark::{Alignment, CodeBlockKind};
use serde_json::Map;
use std::iter;
use std::ops;

flag! {
    /// Whether blocks' content was already counted against the node budget.
    enum Budgeted { Counted, Uncounted }
}

impl Builder<'_> {
    pub(super) fn close_text(&mut self) {
        let Some(inl) = self.inline.take() else {
            return;
        };
        self.implicit = false;
        let (kind, fresh) = (inl.kind, inl.fresh);
        let (nodes, carrier) = inl.finish();
        let blocks = match kind {
            TextKind::Para => blocks::para_blocks(nodes, Nbsp::from(self.nbsp)),
            TextKind::Heading(level) => vec![blocks::heading(level, nodes)],
            TextKind::Cell => vec![self.cell(nodes)],
        };
        self.put(blocks, carrier, Budgeted::from(fresh));
    }

    fn cell(&self, nodes: Vec<Node>) -> Node {
        let n = self.frames.len();
        let (head, col) = match self.frames.last() {
            Some(Frame {
                kind: FrameKind::Row(head),
                blocks,
                ..
            }) => (*head, blocks.len()),
            _ => (false, 0),
        };
        let align = match n
            .checked_sub(2)
            .and_then(|i| self.frames.get(i))
            .map(|f| &f.kind)
        {
            Some(FrameKind::Table(a)) => a.get(col).copied().unwrap_or(Alignment::None),
            _ => Alignment::None,
        };
        blocks::cell(CellKind::from(head), align, nodes)
    }

    pub(super) fn open_code(&mut self, kind: CodeBlockKind<'_>) {
        self.close_implicit();
        let info = match kind {
            CodeBlockKind::Fenced(info) => Some(self.pre.restore(&info)),
            CodeBlockKind::Indented => None,
        };
        self.code = Some((info, String::new()));
    }

    pub(super) fn close_code(&mut self) {
        let Some((info, text)) = self.code.take() else {
            return;
        };
        let node = blocks::code(info.as_deref(), &self.pre.restore(&text));
        self.add_leaf(node);
    }

    pub(super) fn close_html(&mut self) {
        let Some(html) = self.html.take() else { return };
        if marker::is_md_marker(&html) {
            return;
        }
        let pre = self.pre;
        match pre
            .block_item(&html)
            .map(|it| (&it.kind, it.source.as_str()))
        {
            Some((Kind::Open(d), _)) => self.push(FrameKind::Dir(d.clone())),
            Some((Kind::Close, src)) => self.close_fence(src),
            Some((Kind::Leaf(d), src)) => self.leaf(d, src),
            Some((Kind::Carrier(c), _)) => self.carrier(c.clone()),
            _ => self.add_leaf(blocks::literal(&pre.restore(&html), self.budget.room())),
        }
    }

    fn close_fence(&mut self, src: &str) {
        self.close_implicit();
        if matches!(self.frames.last().map(|f| &f.kind), Some(FrameKind::Dir(_))) {
            self.pop();
        } else {
            self.add_leaf(blocks::literal(src, self.budget.room()));
        }
    }

    fn leaf(&mut self, d: &super::Dir, src: &str) {
        if let Some(text) = nodes::refused_leaf(d, self.budget) {
            return self.add_leaf(text);
        }
        let in_table = matches!(self.frames.last().map(|f| &f.kind), Some(FrameKind::Dir(t)) if t.kind == "table");
        let node = if d.kind == "tableRow" && !in_table {
            None
        } else {
            nodes::directive(d, Vec::new())
        };
        self.add_leaf(node.unwrap_or_else(|| blocks::literal(src, self.budget.room())));
    }

    fn carrier(&mut self, c: Carrier) {
        self.close_implicit();
        if self.frames.last().is_some_and(|f| f.pending.is_some()) {
            self.add(vec![nodes::paragraph(Vec::new())], None);
        }
        if let Some(f) = self.frames.last_mut() {
            f.pending = Some(c);
        }
    }

    pub(super) fn add_leaf(&mut self, node: Node) {
        self.close_implicit();
        self.budget.spend(node.content.len());
        self.add(vec![node], None);
    }

    fn add(&mut self, blocks: Vec<Node>, own: Option<Carrier>) {
        self.put(blocks, own, Budgeted::Uncounted);
    }

    /// Appends finished blocks to the top frame; block-id comments go to the first one. Past the node budget the
    /// blocks' text goes to the overflow paragraph, unless their content was already counted (`counted`).
    fn put(&mut self, mut blocks: Vec<Node>, own: Option<Carrier>, counted: Budgeted) {
        if self.budget.over() && counted == Budgeted::Uncounted {
            self.spans = None;
            for b in &blocks {
                budget::spill(b, &mut self.overflow);
            }
            return;
        }
        self.budget.spend(blocks.len());
        if self.frames.len() == 1 {
            self.span(blocks.len());
        }
        let Some(top) = self.frames.last_mut() else {
            return;
        };
        if let Some(first) = blocks.first_mut() {
            comments(top, first, own);
        }
        top.blocks.extend(blocks);
    }

    /// Pushes a container; it is flattened when its leaves would pass `MAX_DEPTH` (decision lists never nest).
    pub(super) fn push(&mut self, kind: FrameKind) {
        self.close_implicit();
        let (depth, parent_flat, decisions) = match self.frames.last() {
            Some(f) => (
                f.depth,
                f.flat,
                matches!(&f.kind, FrameKind::Dir(d) if d.kind == "decisionList"),
            ),
            None => (1, false, false),
        };
        let (inc, below, child) = shape(&kind);
        let flat = (child && parent_flat) || (!decisions && depth + inc + below > MAX_DEPTH);
        let depth = if flat || decisions {
            depth
        } else {
            depth + inc
        };
        self.frames
            .push(Frame::new(kind, depth, Nesting::from(flat)));
    }

    pub(super) fn pop_container(&mut self) {
        self.close_implicit();
        while matches!(self.frames.last().map(|f| &f.kind), Some(FrameKind::Dir(_))) {
            self.pop();
        }
        self.pop();
    }

    fn pop(&mut self) {
        if self.frames.len() < 2 {
            return;
        }
        let Some(mut f) = self.frames.pop() else {
            return;
        };
        if let Some(c) = f.pending.take() {
            let mut p = nodes::paragraph(Vec::new());
            nodes::apply(&mut p, &c);
            f.blocks.push(p);
        }
        let counted = !f.blocks.is_empty();
        let built = if f.flat { f.blocks } else { build(f) };
        self.budget
            .spend(built.iter().filter(|b| b.content.is_empty()).count() * 2);
        self.put(built, None, Budgeted::from(counted));
    }

    /// Records the source range of `n` blocks just added at the top level.
    fn span(&mut self, n: usize) {
        let r = self.root_from..self.at.max(self.root_from);
        self.root_from = r.end;
        if let Some(v) = &mut self.spans {
            v.extend(iter::repeat_n(r, n));
        }
    }

    pub(super) fn finish(mut self) -> (Node, Option<Vec<ops::Range<usize>>>) {
        self.close_text();
        while self.frames.len() > 1 {
            self.pop();
        }
        let mut root = self.frames.pop().map_or_default(|f| (f.blocks, f.pending));
        if let Some(c) = root.1.take() {
            let mut p = nodes::paragraph(Vec::new());
            nodes::apply(&mut p, &c);
            root.0.push(p);
            self.at = self.pre.text.len();
            self.span(1);
        }
        let rest = self.overflow.trim_end();
        if !rest.is_empty() {
            root.0
                .push(nodes::paragraph(vec![Node::text(rest, Vec::new())]));
            self.spans = None;
        }
        (Node::element("doc", Map::new(), root.0), self.spans)
    }
}

/// The frame's waiting block-id comment, then the block's own (a list item's first paragraph: after the item id).
fn comments(top: &mut Frame, first: &mut Node, own: Option<Carrier>) {
    let lead = matches!(top.kind, FrameKind::Item) && top.blocks.is_empty();
    if let Some(c) = top.pending.take() {
        nodes::apply(first, &c);
    }
    match own {
        Some(c) if lead && first.kind == "paragraph" => {
            top.lead = c.ids.first().cloned();
            nodes::apply(first, &nodes::rest(&c));
        }
        Some(c) => nodes::apply(first, &c),
        None => {}
    }
}

/// A frame's added node depth, the levels its leaves need below it, and whether it follows its parent's flattening.
fn shape(kind: &FrameKind) -> (usize, usize, bool) {
    match kind {
        FrameKind::Table(_) => (2, 3, false),
        FrameKind::Dir(d) if matches!(d.kind, "table" | "columns") => {
            (if d.kind == "table" { 2 } else { 1 }, 3, false)
        }
        FrameKind::List(_) => (1, 3, false),
        FrameKind::Row(_) => (0, 3, true),
        FrameKind::Item => (1, 2, true),
        FrameKind::Root | FrameKind::Quote(_) | FrameKind::Dir(_) => (1, 2, false),
    }
}

fn build(f: Frame) -> Vec<Node> {
    match f.kind {
        FrameKind::Root => f.blocks,
        FrameKind::Quote(k) => vec![blocks::quote(k, f.blocks)],
        FrameKind::List(start) => nodes::lists(start, f.blocks),
        FrameKind::Item => vec![nodes::item(f.blocks, f.task, f.lead)],
        FrameKind::Dir(d) => {
            let content = match d.kind {
                "decisionList" => nodes::decisions(f.blocks),
                "table" => nodes::table_rows(f.blocks),
                _ => f.blocks,
            };
            nodes::directive(&d, content).into_iter().collect()
        }
        FrameKind::Table(_) => vec![Node::element("table", Map::new(), f.blocks)],
        FrameKind::Row(_) => vec![Node::element("tableRow", Map::new(), f.blocks)],
    }
}
