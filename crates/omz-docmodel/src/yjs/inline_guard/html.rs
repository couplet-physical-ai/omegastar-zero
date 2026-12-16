//! Real `span.os-unknown` placeholders of an HTML body per enclosing `data-block-id`. Only a start tag counts (text
//! cannot fake one), never inside `pre`/`code`, raw-text elements or the subtrees the HTML reader drops.
use super::Marks;
use crate::html;
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;

const VOID: &[&str] = &[
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "image", "img",
    "input", "keygen", "link", "meta", "param", "source", "track", "wbr",
];
/// Code, and the subtrees the HTML reader drops: no placeholder counts inside.
const OPAQUE: &[&str] = &[
    "pre", "code", "applet", "audio", "button", "canvas", "datalist", "frameset", "math", "meter",
    "object", "output", "progress", "select", "svg", "template", "video",
];
const RAW: &[(&str, RawKind)] = &[
    ("script", RawKind::ScriptData),
    ("style", RawKind::Rawtext),
    ("iframe", RawKind::Rawtext),
    ("noembed", RawKind::Rawtext),
    ("noframes", RawKind::Rawtext),
    ("noscript", RawKind::Rawtext),
    ("textarea", RawKind::Rcdata),
    ("title", RawKind::Rcdata),
    ("xmp", RawKind::Rawtext),
];
/// Open elements tracked at most (deeper ones are not opened, like the reader's `MAX_OPEN`).
const MAX_OPEN: usize = 160;
const MAX_INPUT: usize = 64 << 20;

/// The placeholder `render_html` writes: its exact occurrences give the positions (`tokens`).
const SPAN: &str = "<span class=\"os-unknown\">Content this version cannot show</span>";

/// The real placeholders of `html` per block id and every `data-block-id` it carries; the unit offsets of the ones
/// written exactly as `render_html` writes them.
pub(super) fn count(html: &str) -> Marks {
    let mut marks = tags(html);
    let at = super::tokens::count(html, SPAN, html::parse_raw);
    (marks.at, marks.len) = (at.at, at.len);
    marks
}

fn tags(html: &str) -> Marks {
    let sink = Sink(RefCell::new(Counter::default()));
    let tok = Tokenizer::new(sink, TokenizerOpts::default());
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(
        html.get(..html.floor_char_boundary(MAX_INPUT))
            .unwrap_or_default(),
    ));
    match tok.feed(&input) {
        TokenizerResult::Done
        | TokenizerResult::Script(())
        | TokenizerResult::EncodingIndicator(_) => {}
    }
    tok.end();
    tok.sink.0.into_inner().marks
}

struct Sink(RefCell<Counter>);

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        let Token::TagToken(tag) = token else {
            return TokenSinkResult::Continue;
        };
        match self.0.try_borrow_mut() {
            Ok(mut c) => c.tag(&tag),
            Err(_) => TokenSinkResult::Continue,
        }
    }
}

/// One open element: its name, its block id, and whether nothing inside counts.
struct Open {
    name: String,
    id: Option<String>,
    opaque: bool,
}

#[derive(Default)]
struct Counter {
    stack: Vec<Open>,
    marks: Marks,
}

flag! {
    /// How a start tag ends.
    enum Closing { SelfClosing, Open }
}

impl Counter {
    fn tag(&mut self, tag: &Tag) -> TokenSinkResult<()> {
        let name: &str = &tag.name;
        if tag.kind == TagKind::EndTag {
            if let Some(at) = self.stack.iter().rposition(|o| o.name == name) {
                self.stack.truncate(at);
            }
            return TokenSinkResult::Continue;
        }
        let id = attr(tag, "data-block-id");
        self.marks.ids.extend(id.clone());
        if name == "span" && !self.inside_opaque() && has_class(tag, "os-unknown") {
            let at = self
                .stack
                .iter()
                .rev()
                .find_map(|o| o.id.clone())
                .unwrap_or_default();
            *self.marks.per_id.entry(at).or_default() += 1;
        }
        self.open(name, id, Closing::from(tag.self_closing))
    }

    fn open(
        &mut self,
        name: &str,
        id: Option<String>,
        self_closing: Closing,
    ) -> TokenSinkResult<()> {
        let raw = RAW.iter().find(|(n, _)| *n == name).map(|(_, k)| *k);
        let plain = name == "plaintext";
        if !VOID.contains(&name) && self_closing == Closing::Open && self.stack.len() < MAX_OPEN {
            let opaque = OPAQUE.contains(&name) || raw.is_some() || plain;
            self.stack.push(Open {
                name: name.to_string(),
                id,
                opaque,
            });
        }
        match (raw, plain) {
            (Some(kind), _) => TokenSinkResult::RawData(kind),
            (None, true) => TokenSinkResult::Plaintext,
            (None, false) => TokenSinkResult::Continue,
        }
    }

    fn inside_opaque(&self) -> bool {
        self.stack.iter().any(|o| o.opaque)
    }
}

fn attr(tag: &Tag, name: &str) -> Option<String> {
    tag.attrs
        .iter()
        .find(|a| &*a.name.local == name)
        .map(|a| a.value.to_string())
}

fn has_class(tag: &Tag, class: &str) -> bool {
    attr(tag, "class").is_some_and(|v| v.split_ascii_whitespace().any(|c| c == class))
}
