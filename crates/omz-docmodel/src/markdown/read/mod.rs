//! Markdown → node tree: pulldown-cmark events over the pre-pass output, folded into schema nodes on a frame
//! stack (`frames.rs`); deep containers are flattened and content past the budget (`budget.rs`) becomes text.
mod blocks;
mod budget;
mod frames;
mod inline;
mod nodes;
mod tags;

use super::scan::{self, Pre};
use super::syntax::{Carrier, Dir};
use crate::model::{Mark, Node};
use budget::Budget;
use inline::{Inline, TextKind};
use pulldown_cmark::{
    Alignment, BlockQuoteKind, Event, HeadingLevel, LinkType, Parser, Tag, TagEnd,
};
use serde_json::Value;
use std::ops::Range;

use crate::attrs;
use crate::markdown::read::inline::MathMode;
use crate::urls;
pub(crate) use budget::fit;
pub(super) use nodes::{alias_out, hidden, label_attr};

/// Parses markdown into an unrepaired `doc` node.
pub(super) fn parse(md: &str) -> Node {
    parse_spans(md).0
}

/// `parse`, plus the `ReadNotes` entries of the URLs the read refused.
pub(super) fn parse_noted(md: &str) -> (Node, Vec<String>) {
    let (root, _, refused) = run(md);
    (root, refused)
}

/// `parse`, plus each top-level block's byte range in `md` (`None` when the pre-pass had to change the input
/// itself or the node budget ran out).
pub(super) fn parse_spans(md: &str) -> (Node, Option<Vec<Range<usize>>>) {
    let (root, spans, _) = run(md);
    (root, spans)
}

type Spans = Option<Vec<Range<usize>>>;

fn heading_level(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

fn run(md: &str) -> (Node, Spans, Vec<String>) {
    let pre = scan::prepare(md);
    let budget = Budget::default();
    let mut b = Builder::new(&pre, &budget);
    for (ev, r) in Parser::new_ext(&pre.text, scan::options()).into_offset_iter() {
        b.at = if matches!(ev, Event::Start(_)) {
            r.start
        } else {
            r.end
        };
        b.event(ev, r);
    }
    let (mut root, spans) = b.finish();
    budget::cap_text(&mut root, &mut budget::text_budget());
    let original = |r: Range<usize>| Some(pre.original(r.start)?..pre.original(r.end)?);
    (
        root,
        spans.and_then(|v| v.into_iter().map(original).collect()),
        budget.take_refused(),
    )
}

enum FrameKind {
    Root,
    Quote(Option<BlockQuoteKind>),
    List(Option<u64>),
    Item,
    Dir(Dir),
    Table(Vec<Alignment>),
    Row(bool),
}

struct Frame {
    kind: FrameKind,
    blocks: Vec<Node>,
    /// A block-id comment waiting for the next block.
    pending: Option<Carrier>,
    task: Option<bool>,
    /// A list item's own id, from the comment on its first line.
    lead: Option<String>,
    depth: usize,
    /// Too deep: children are spliced into the parent instead of building a node.
    flat: bool,
}

flag! {
    /// Whether a frame builds a node or splices its children into the parent.
    enum Nesting { Flat, Nested }
}

impl Frame {
    fn new(kind: FrameKind, depth: usize, flat: Nesting) -> Frame {
        Frame {
            kind,
            blocks: Vec::new(),
            pending: None,
            task: None,
            lead: None,
            depth,
            flat: flat == Nesting::Flat,
        }
    }
}

struct Builder<'p> {
    pre: &'p Pre,
    budget: &'p Budget,
    frames: Vec<Frame>,
    inline: Option<Inline<'p>>,
    implicit: bool,
    nbsp: bool,
    code: Option<(Option<String>, String)>,
    html: Option<String>,
    /// The text of blocks past the node budget, one paragraph at the end.
    overflow: String,
    /// Where the current event starts (an opening tag) or ends; top-level blocks span from the previous one's end.
    at: usize,
    root_from: usize,
    spans: Option<Vec<Range<usize>>>,
}

flag! {
    /// A task item's state.
    enum TaskState { Done, Open }
}

impl<'p> Builder<'p> {
    fn new(pre: &'p Pre, budget: &'p Budget) -> Builder<'p> {
        Builder {
            pre,
            budget,
            frames: vec![Frame::new(FrameKind::Root, 1, Nesting::Nested)],
            inline: None,
            implicit: false,
            nbsp: false,
            code: None,
            html: None,
            overflow: String::new(),
            at: 0,
            root_from: 0,
            spans: Some(Vec::new()),
        }
    }

    fn event(&mut self, ev: Event<'_>, r: Range<usize>) {
        match ev {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(t) => self.text(&t, r),
            Event::Code(t) => self.inline_mut().code(&t),
            Event::InlineMath(t) => self.inline_mut().math(&t, MathMode::Inline),
            Event::DisplayMath(t) => self.inline_mut().math(&t, MathMode::Display),
            Event::Html(t) | Event::InlineHtml(t) => self.html_text(&t),
            other @ (Event::FootnoteReference(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::TaskListMarker(_)) => self.other(&other),
        }
    }

    fn other(&mut self, ev: &Event<'_>) {
        match ev {
            Event::SoftBreak => self.inline_mut().soft_break(),
            Event::HardBreak => self.inline_mut().hard_break(),
            Event::Rule => self.add_leaf(Node::element(
                "horizontalRule",
                serde_json::Map::new(),
                Vec::new(),
            )),
            Event::TaskListMarker(checked) => self.task(TaskState::from(*checked)),
            Event::Start(_)
            | Event::End(_)
            | Event::Text(_)
            | Event::Code(_)
            | Event::InlineMath(_)
            | Event::DisplayMath(_)
            | Event::Html(_)
            | Event::InlineHtml(_)
            | Event::FootnoteReference(_) => {}
        }
    }

    fn start(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Paragraph => self.open_text(TextKind::Para),
            Tag::Heading { level, .. } => self.open_text(TextKind::Heading(heading_level(level))),
            Tag::BlockQuote(k) => self.push(FrameKind::Quote(k)),
            Tag::CodeBlock(k) => self.open_code(k),
            Tag::HtmlBlock => {
                self.close_implicit();
                self.html = Some(String::new());
            }
            Tag::List(start) => self.push(FrameKind::List(start)),
            Tag::Item => self.push(FrameKind::Item),
            t @ (Tag::FootnoteDefinition(_)
            | Tag::DefinitionList
            | Tag::DefinitionListTitle
            | Tag::DefinitionListDefinition
            | Tag::Table(_)
            | Tag::TableHead
            | Tag::TableRow
            | Tag::TableCell
            | Tag::Emphasis
            | Tag::Strong
            | Tag::Strikethrough
            | Tag::Superscript
            | Tag::Subscript
            | Tag::Link { .. }
            | Tag::Image { .. }
            | Tag::MetadataBlock(_)) => self.start_more(t),
        }
    }

    fn start_more(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Table(aligns) => self.push(FrameKind::Table(aligns)),
            Tag::TableHead => self.push(FrameKind::Row(true)),
            Tag::TableRow => self.push(FrameKind::Row(false)),
            Tag::TableCell => self.open_text(TextKind::Cell),
            Tag::Link {
                link_type,
                dest_url,
                ..
            } => self.link(link_type, &dest_url),
            Tag::Image {
                dest_url, title, ..
            } => self.inline_mut().open_image(&dest_url, &title),
            t @ (Tag::Paragraph
            | Tag::Heading { .. }
            | Tag::BlockQuote(_)
            | Tag::CodeBlock(_)
            | Tag::HtmlBlock
            | Tag::List(_)
            | Tag::Item
            | Tag::FootnoteDefinition(_)
            | Tag::DefinitionList
            | Tag::DefinitionListTitle
            | Tag::DefinitionListDefinition
            | Tag::Emphasis
            | Tag::Strong
            | Tag::Strikethrough
            | Tag::Superscript
            | Tag::Subscript
            | Tag::MetadataBlock(_)) => {
                let mark = match t {
                    Tag::Emphasis => "italic",
                    Tag::Strong => "bold",
                    Tag::Strikethrough => "strike",
                    Tag::Paragraph
                    | Tag::Heading { .. }
                    | Tag::BlockQuote(_)
                    | Tag::CodeBlock(_)
                    | Tag::HtmlBlock
                    | Tag::List(_)
                    | Tag::Item
                    | Tag::FootnoteDefinition(_)
                    | Tag::DefinitionList
                    | Tag::DefinitionListTitle
                    | Tag::DefinitionListDefinition
                    | Tag::Table(_)
                    | Tag::TableHead
                    | Tag::TableRow
                    | Tag::TableCell
                    | Tag::Superscript
                    | Tag::Subscript
                    | Tag::Link { .. }
                    | Tag::Image { .. }
                    | Tag::MetadataBlock(_) => return,
                };
                self.inline_mut().open_mark(Mark::new(mark));
            }
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::TableCell => self.close_text(),
            TagEnd::CodeBlock => self.close_code(),
            TagEnd::HtmlBlock => self.close_html(),
            TagEnd::BlockQuote(_)
            | TagEnd::List(_)
            | TagEnd::Item
            | TagEnd::Table
            | TagEnd::TableHead
            | TagEnd::TableRow => self.pop_container(),
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough | TagEnd::Link => {
                self.inline_mut().close_mark();
            }
            TagEnd::Image => self.inline_mut().close_image(),
            TagEnd::FootnoteDefinition
            | TagEnd::DefinitionList
            | TagEnd::DefinitionListTitle
            | TagEnd::DefinitionListDefinition
            | TagEnd::Superscript
            | TagEnd::Subscript
            | TagEnd::MetadataBlock(_) => {}
        }
    }

    fn text(&mut self, t: &str, r: Range<usize>) {
        if let Some((_, code)) = &mut self.code {
            code.push_str(t);
        } else if let Some(html) = &mut self.html {
            html.push_str(t);
        } else {
            let blank = self.inline.as_ref().is_none_or(Inline::is_blank);
            self.inline_mut().text(t);
            if blank {
                self.nbsp = self.pre.text.get(r) == Some("&nbsp;");
            }
        }
    }

    fn html_text(&mut self, t: &str) {
        match &mut self.html {
            Some(html) => html.push_str(t),
            None => self.inline_mut().html(t),
        }
    }

    fn inline_mut(&mut self) -> &mut Inline<'p> {
        if self.inline.is_none() {
            self.implicit = true;
            self.nbsp = false;
        }
        let (pre, budget) = (self.pre, self.budget);
        self.inline
            .get_or_insert_with(|| Inline::new(pre, budget, TextKind::Para))
    }

    /// A link mark; refused by the URL rule (noted) or past the attribute budget the mark has no `href` and repair
    /// drops it (the text stays).
    fn link(&mut self, kind: LinkType, dest: &str) {
        let href = self.pre.restore(dest);
        let href = if kind == LinkType::Email && !href.starts_with("mailto:") {
            format!("mailto:{href}")
        } else {
            href
        };
        let href = urls::as_written(&href).to_string();
        let ok = attrs::url_ok_for("link", "href", &href);
        if !ok && !href.is_empty() {
            self.budget.refuse("link", &href);
        }
        let mut mark = Mark::new("link");
        if ok && self.budget.attr(href.len()) {
            mark.attrs.insert("href".into(), Value::String(href));
        }
        self.inline_mut().open_mark(mark);
    }

    fn task(&mut self, checked: TaskState) {
        if let Some(f) = self
            .frames
            .last_mut()
            .filter(|f| matches!(f.kind, FrameKind::Item))
        {
            f.task = Some(checked == TaskState::Done);
        }
    }

    fn open_text(&mut self, kind: TextKind) {
        self.close_implicit();
        self.nbsp = false;
        self.implicit = false;
        self.inline = Some(Inline::new(self.pre, self.budget, kind));
    }

    fn close_implicit(&mut self) {
        if self.implicit && self.inline.is_some() {
            self.close_text();
        }
        self.implicit = false;
    }
}
