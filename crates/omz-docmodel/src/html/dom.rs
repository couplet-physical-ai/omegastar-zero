//! html5ever's tokenizer feeding a small arena DOM. Not its tree builder: its scope checks are quadratic in nesting
//! depth (5 000 nested divs: 9 s in a debug build), so this one caps open elements and keeps the common implied ends.
use super::arena::{DNode, Dom, ROOT};
use super::tags::{self, Raw};
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;
use std::collections::HashMap;
use std::mem;

/// Most open elements; deeper start tags are unwrapped (their content lands in the deepest open element).
pub(super) const MAX_OPEN: usize = 160;
const MAX_ELEMENTS: usize = 1_000_000;
/// Input past this is cut (the tokenizer's buffers are limited to 4 GiB anyway).
const MAX_INPUT: usize = 64 << 20;

/// Parses `html` into the arena; element 0 is a synthetic root.
pub(super) fn parse(html: &str) -> Dom {
    let cut = html.floor_char_boundary(MAX_INPUT);
    let sink = Sink(RefCell::new(Builder::new()));
    let tok = Tokenizer::new(sink, TokenizerOpts::default());
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(html.get(..cut).unwrap_or_default()));
    match tok.feed(&input) {
        TokenizerResult::Done
        | TokenizerResult::Script(())
        | TokenizerResult::EncodingIndicator(_) => {}
    }
    tok.end();
    Dom::from_nodes(tok.sink.0.into_inner().nodes)
}

struct Sink(RefCell<Builder>);

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        match self.0.try_borrow_mut() {
            Ok(mut b) => b.token(token),
            Err(_) => TokenSinkResult::Continue,
        }
    }
}

struct Builder {
    nodes: Vec<DNode>,
    stack: Vec<usize>,
    /// Open elements per name, so scope searches for a name that is not open cost nothing.
    open_count: HashMap<String, u32>,
    /// Start tags not opened because the stack was full; their end tags are swallowed.
    overflow: HashMap<String, u32>,
    /// Inside a dropped subtree: its element name and nesting count.
    skip: Option<(String, u32)>,
    strip_lf: bool,
}

flag! {
    /// What happens to a line feed at the start of a text run.
    enum LeadingLf { Strip, Keep }
}

impl Builder {
    fn new() -> Builder {
        let root = DNode::Element {
            name: "#root".into(),
            attrs: Vec::new(),
            children: Vec::new(),
        };
        let (open_count, overflow) = (HashMap::new(), HashMap::new());
        Builder {
            nodes: vec![root],
            stack: vec![ROOT],
            open_count,
            overflow,
            skip: None,
            strip_lf: false,
        }
    }

    fn token(&mut self, token: Token) -> TokenSinkResult<()> {
        if matches!(token, Token::ParseError(_) | Token::EOFToken) {
            return TokenSinkResult::Continue;
        }
        let strip = mem::take(&mut self.strip_lf);
        match token {
            Token::TagToken(tag) => self.tag(tag),
            Token::CharacterTokens(t) => {
                self.chars(&t, LeadingLf::from(strip));
                TokenSinkResult::Continue
            }
            Token::DoctypeToken(_)
            | Token::CommentToken(_)
            | Token::NullCharacterToken
            | Token::EOFToken
            | Token::ParseError(_) => TokenSinkResult::Continue,
        }
    }

    fn tag(&mut self, tag: Tag) -> TokenSinkResult<()> {
        if self.skip.is_some() {
            return self.skipping(&tag);
        }
        match tag.kind {
            TagKind::StartTag => self.start(tag),
            TagKind::EndTag => {
                self.end(&tag.name);
                TokenSinkResult::Continue
            }
        }
    }

    fn skipping(&mut self, tag: &Tag) -> TokenSinkResult<()> {
        let Some((root, depth)) = self.skip.as_mut() else {
            return TokenSinkResult::Continue;
        };
        if *tag.name != **root {
            return raw_inside(root, tag);
        }
        match tag.kind {
            TagKind::StartTag if !tag.self_closing => *depth += 1,
            TagKind::EndTag => *depth = depth.saturating_sub(1),
            TagKind::StartTag => {}
        }
        if *depth == 0 {
            self.skip = None;
        }
        TokenSinkResult::Continue
    }

    fn start(&mut self, tag: Tag) -> TokenSinkResult<()> {
        let name: &str = &tag.name;
        if let Some(raw) = tags::raw(name) {
            return self.raw(tag, raw);
        }
        if tags::is_dropped(name) {
            if !tag.self_closing {
                self.skip = Some((name.to_string(), 1));
            }
            return TokenSinkResult::Continue;
        }
        if !tags::is_ignored_void(name) {
            self.implied_end(name);
            self.open(tag);
        }
        TokenSinkResult::Continue
    }

    fn raw(&mut self, tag: Tag, raw: Raw) -> TokenSinkResult<()> {
        match raw {
            Raw::Drop(kind) => {
                self.skip = Some((tag.name.to_string(), 1));
                TokenSinkResult::RawData(kind)
            }
            Raw::Keep(kind) => {
                self.implied_end(&tag.name);
                self.open(tag);
                TokenSinkResult::RawData(kind)
            }
            Raw::Plain => {
                self.implied_end(&tag.name);
                self.open(tag);
                TokenSinkResult::Plaintext
            }
        }
    }

    fn open(&mut self, tag: Tag) {
        let name = tag.name.to_string();
        let void = tags::is_void(&name);
        if self.nodes.len() >= MAX_ELEMENTS || (!void && self.stack.len() >= MAX_OPEN) {
            if !void {
                *self.overflow.entry(name).or_default() += 1;
            }
            return;
        }
        let attrs = tag
            .attrs
            .into_iter()
            .map(|a| (a.name.local.to_string(), a.value.to_string()))
            .collect();
        if !void {
            self.strip_lf = tags::strips_lf(&name);
            *self.open_count.entry(name.clone()).or_default() += 1;
        }
        let id = self.append(DNode::Element {
            name,
            attrs,
            children: Vec::new(),
        });
        if !void {
            self.stack.push(id);
        }
    }

    fn append(&mut self, node: DNode) -> usize {
        let id = self.nodes.len();
        self.nodes.push(node);
        let parent = self.stack.last().copied().unwrap_or(ROOT);
        if let Some(DNode::Element { children, .. }) = self.nodes.get_mut(parent) {
            children.push(id);
        }
        id
    }

    fn end(&mut self, name: &str) {
        if name == "br" {
            let br = Tag {
                kind: TagKind::StartTag,
                name: "br".into(),
                self_closing: false,
                attrs: Vec::new(),
                had_duplicate_attributes: false,
            };
            return self.open(br);
        }
        if let Some(n) = self.overflow.get_mut(name).filter(|n| **n > 0) {
            *n -= 1;
            return;
        }
        if let Some(i) = self.find_open(name, tags::end_scope(name)) {
            self.pop_to(i);
        }
    }

    /// Closes the open element at stack index `i` and everything inside it.
    fn pop_to(&mut self, i: usize) {
        while self.stack.len() > i.max(1) {
            let Some(id) = self.stack.pop() else { return };
            if let Some(DNode::Element { name, .. }) = self.nodes.get(id)
                && let Some(n) = self.open_count.get_mut(name.as_str())
            {
                *n = n.saturating_sub(1);
            }
        }
    }

    /// The stack index of the innermost open `name`, unless a `stop` element comes first.
    fn find_open(&self, name: &str, stop: &[&str]) -> Option<usize> {
        self.find_any(&[name], stop)
    }

    fn find_any(&self, names: &[&str], stop: &[&str]) -> Option<usize> {
        if names
            .iter()
            .all(|n| self.open_count.get(*n).is_none_or(|c| *c == 0))
        {
            return None;
        }
        for i in (1..self.stack.len()).rev() {
            let n = self.name_at(i);
            if names.contains(&n) {
                return Some(i);
            }
            if stop.contains(&n) {
                return None;
            }
        }
        None
    }

    fn name_at(&self, i: usize) -> &str {
        match self.stack.get(i).and_then(|&id| self.nodes.get(id)) {
            Some(DNode::Element { name, .. }) => name,
            _ => "",
        }
    }

    fn implied_end(&mut self, name: &str) {
        if tags::closes_p(name)
            && let Some(i) = self.find_open("p", tags::button_scope())
        {
            self.pop_to(i);
        }
        if let Some((close, stop)) = tags::implied(name)
            && let Some(i) = self.find_any(close, stop)
        {
            self.pop_to(i);
        }
        let top = self.stack.len().saturating_sub(1);
        if tags::is_heading(name) && tags::is_heading(self.name_at(top)) {
            self.pop_to(top);
        }
    }

    fn chars(&mut self, text: &str, strip_lf: LeadingLf) {
        if self.skip.is_some() {
            return;
        }
        let text = if strip_lf == LeadingLf::Strip {
            text.strip_prefix('\n').unwrap_or(text)
        } else {
            text
        };
        if text.is_empty() {
            return;
        }
        let parent = self.stack.last().copied().unwrap_or(ROOT);
        let last = match self.nodes.get(parent) {
            Some(DNode::Element { children, .. }) => children.last().copied(),
            _ => None,
        };
        if let Some(DNode::Text(t)) = last.and_then(|l| self.nodes.get_mut(l)) {
            t.push_str(text);
            return;
        }
        self.append(DNode::Text(text.to_string()));
    }
}

/// Inside a dropped HTML element, raw-text children still switch the tokenizer (so `</template>` in a script
/// string does not end the skip); inside svg/math they do not.
fn raw_inside(root: &str, tag: &Tag) -> TokenSinkResult<()> {
    let raw = if tag.kind == TagKind::StartTag && !tags::is_foreign(root) {
        tags::raw(&tag.name)
    } else {
        None
    };
    match raw {
        Some(Raw::Drop(kind) | Raw::Keep(kind)) => TokenSinkResult::RawData(kind),
        _ => TokenSinkResult::Continue,
    }
}
