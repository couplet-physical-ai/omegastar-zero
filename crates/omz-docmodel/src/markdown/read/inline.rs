// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The inline content of one textblock: marked text, atoms from directives, whitelisted HTML tags, images.
use super::super::scan::{Kind, Piece, Pre};
use super::super::syntax::{Carrier, Dir};
use super::budget::Budget;
use super::nodes;
use super::tags::{Tag, tag};
use crate::attrs;
use crate::model::{Mark, Node};
use crate::norm;
use crate::render::marker;
use crate::text;
use crate::urls;
use serde_json::{Map, Value};
use std::mem;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum TextKind {
    Para,
    Heading(u8),
    Cell,
}

pub(super) struct Inline<'p> {
    pre: &'p Pre,
    budget: &'p Budget,
    pub kind: TextKind,
    nodes: Vec<Node>,
    marks: Vec<Mark>,
    tags: Vec<Mark>,
    buf: String,
    pub carrier: Option<Carrier>,
    image: Option<Image>,
    /// Opened within the node budget: the finished textblock is kept even if its own content used the rest.
    pub fresh: bool,
}

struct Image {
    src: String,
    title: String,
    alt: String,
    nested: usize,
}

flag! {
    /// How math is set.
    pub(super) enum MathMode { Display, Inline }
}

impl<'p> Inline<'p> {
    pub(super) fn new(pre: &'p Pre, budget: &'p Budget, kind: TextKind) -> Inline<'p> {
        Inline {
            pre,
            budget,
            kind,
            nodes: Vec::new(),
            marks: Vec::new(),
            tags: Vec::new(),
            buf: String::new(),
            carrier: None,
            image: None,
            fresh: !budget.over(),
        }
    }

    pub(super) fn text(&mut self, s: &str) {
        if let Some(img) = &mut self.image {
            img.alt.push_str(&self.pre.restore(s));
            return;
        }
        if self.nodes.is_empty() && self.buf.is_empty() && self.carrier.is_none() {
            let rest = self.leading_carrier(s);
            self.buf.push_str(rest);
            return;
        }
        self.buf.push_str(s);
    }

    /// A block-id comment at the very start of the textblock; returns the text after it.
    fn leading_carrier<'s>(&mut self, s: &'s str) -> &'s str {
        let Some((i, rest)) = self.pre.leading(s) else {
            return s;
        };
        let Some(Kind::Carrier(c)) = self.pre.items.get(i).map(|it| &it.kind) else {
            return s;
        };
        self.carrier = Some(c.clone());
        rest.trim_start_matches([' ', '\t'])
    }

    /// Nothing but a leading block-id comment so far.
    pub(super) fn is_blank(&self) -> bool {
        self.nodes.is_empty() && self.buf.is_empty() && self.image.is_none()
    }

    /// A line break right after a leading block-id comment is not text (the writer puts text that could hold a tag
    /// on the next line, since `CommonMark` reads the rest of a comment-led line as raw HTML).
    pub(super) fn soft_break(&mut self) {
        if self.carrier.is_none() || !self.is_blank() {
            self.text(" ");
        }
    }

    pub(super) fn hard_break(&mut self) {
        if let Some(img) = &mut self.image {
            img.alt.push(' ');
            return;
        }
        self.flush();
        self.push(Node::element("hardBreak", Map::new(), Vec::new()));
    }

    pub(super) fn code(&mut self, s: &str) {
        let s = self.pre.restore(s);
        if let Some(img) = &mut self.image {
            img.alt.push_str(&s);
            return;
        }
        self.flush();
        let mut marks = self.marks_now();
        marks.push(Mark::new("code"));
        self.push(Node::text(&s, marks));
    }

    pub(super) fn math(&mut self, s: &str, display: MathMode) {
        let latex = self.pre.restore(s);
        if let Some(img) = &mut self.image {
            img.alt.push_str(&latex);
            return;
        }
        self.flush();
        let kind = if display == MathMode::Display {
            "__display"
        } else {
            "math"
        };
        let mut n = Node::element(kind, Map::new(), Vec::new());
        n.attrs.insert("latex".into(), Value::String(latex));
        n.marks = self.marks_now();
        self.push(n);
    }

    pub(super) fn html(&mut self, s: &str) {
        if let Some(img) = &mut self.image {
            img.alt.push_str(&self.pre.restore(s));
            return;
        }
        if marker::is_md_marker(s) {
            return;
        }
        self.flush();
        match tag(s) {
            Some(Tag::Open(m)) => self.tags.push(m),
            Some(Tag::Close(kind)) if self.tags.iter().any(|m| m.kind == kind) => {
                if let Some(i) = self.tags.iter().rposition(|m| m.kind == kind) {
                    self.tags.remove(i);
                }
            }
            Some(Tag::Br) => self.push(Node::element("hardBreak", Map::new(), Vec::new())),
            _ => self.literal(s),
        }
    }

    pub(super) fn open_mark(&mut self, mark: Mark) {
        if self.image.is_none() {
            self.flush();
            self.marks.push(mark);
        }
    }

    pub(super) fn close_mark(&mut self) {
        if self.image.is_none() {
            self.flush();
            self.marks.pop();
        }
    }

    pub(super) fn open_image(&mut self, src: &str, title: &str) {
        if let Some(img) = &mut self.image {
            img.nested += 1;
            return;
        }
        self.flush();
        self.image = Some(Image {
            src: src.to_string(),
            title: title.to_string(),
            alt: String::new(),
            nested: 0,
        });
    }

    pub(super) fn close_image(&mut self) {
        match &mut self.image {
            Some(img) if img.nested > 0 => img.nested -= 1,
            _ => self.finish_image(),
        }
    }

    fn finish_image(&mut self) {
        let Some(img) = self.image.take() else { return };
        let (src, title) = (self.pre.restore(&img.src), self.pre.restore(&img.title));
        let src = urls::as_written(&src).to_string();
        if self.refused_image(&src, &img.alt) {
            return;
        }
        let block = matches!(self.kind, TextKind::Para | TextKind::Cell)
            && self.budget.attr(src.len() + title.len() + img.alt.len());
        if let Some(node) = image_node(&src, &img.alt, &title).filter(|_| block) {
            self.push(node);
        } else if !img.alt.is_empty() {
            self.push(Node::text(&img.alt, self.marks_now()));
        }
    }

    /// A source the rule refuses (noted) leaves the alt text, else a placeholder; never the URL as text.
    fn refused_image(&mut self, src: &str, alt: &str) -> bool {
        if src.is_empty() || attrs::url_ok_for("image", "src", src) {
            return false;
        }
        self.budget.refuse("image", src);
        let text = if alt.trim().is_empty() {
            urls::removed_image(src)
        } else {
            alt.to_string()
        };
        self.push(Node::text(&text, self.marks_now()));
        true
    }

    /// Adds an inline node; past the node budget it joins the plain text before it instead.
    fn push(&mut self, n: Node) {
        if !self.budget.over() {
            self.budget.spend(1);
            return self.nodes.push(n);
        }
        let text = text::inline_text(&n);
        match self.nodes.last_mut() {
            Some(last) if last.is_text() && last.marks.is_empty() => {
                last.text.get_or_insert_default().push_str(&text);
            }
            _ if !text.is_empty() => self.nodes.push(Node::text(&text, Vec::new())),
            _ => {}
        }
    }

    fn marks_now(&self) -> Vec<Mark> {
        self.marks.iter().chain(&self.tags).cloned().collect()
    }

    fn literal(&mut self, s: &str) {
        let s = self.pre.restore(s);
        self.push(Node::text(&s, self.marks_now()));
    }

    fn flush(&mut self) {
        if self.buf.is_empty() {
            return;
        }
        let buf = mem::take(&mut self.buf);
        for piece in self.pre.pieces(&buf) {
            match piece {
                Piece::Text(t) => self.push(Node::text(t, self.marks_now())),
                Piece::Item(i) => self.item(i),
            }
        }
    }

    fn item(&mut self, i: usize) {
        let Some(item) = self.pre.items.get(i) else {
            return;
        };
        let atom = match &item.kind {
            Kind::Inline(dir) => nodes::directive(dir, Vec::new()),
            Kind::Open(_) | Kind::Close | Kind::Leaf(_) | Kind::Carrier(_) | Kind::Literal => None,
        };
        match atom {
            Some(mut n) => {
                n.marks = self.marks_now();
                self.push(n);
            }
            None => self.push(Node::text(&item.source, self.marks_now())),
        }
    }

    /// The finished inline nodes (text not yet merged) and the leading block-id comment.
    pub(super) fn finish(mut self) -> (Vec<Node>, Option<Carrier>) {
        self.finish_image();
        self.flush();
        (norm::merge_text(self.nodes), self.carrier)
    }
}

fn image_node(src: &str, alt: &str, title: &str) -> Option<Node> {
    let mut attrs = vec![
        ("src".to_string(), src.to_string()),
        ("alt".to_string(), alt.to_string()),
    ];
    if !title.is_empty() {
        attrs.push(("caption".to_string(), title.to_string()));
    }
    let dir = Dir {
        kind: "image",
        label: None,
        attrs,
    };
    nodes::directive(&dir, Vec::new()).filter(|n| n.attr_str("src").is_some())
}
