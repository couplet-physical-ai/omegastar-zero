//! Tolerant reading of storage XHTML: html5ever's tokenizer (entities, CDATA, sloppy HTML) feeding our own
//! stack-based builder, so `<x/>` self-closes, prefixes stay in names and nothing recurses.
use super::dom::{Dom, El, Kid};
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;

/// Bodies are cut here (bytes) so the document stays under the text limit.
const MAX_INPUT: usize = 12 << 20;
/// Elements kept; later tags are ignored and their text flows into the open element.
const MAX_ELEMENTS: usize = 300_000;
/// How far down the open stack an end tag looks for its start tag (keeps hostile input linear).
const CLOSE_WINDOW: usize = 512;
const VOID: &[&str] = &[
    "br", "hr", "img", "col", "input", "wbr", "meta", "link", "area", "base", "embed", "source",
];

pub(super) struct Parsed {
    pub dom: Dom,
    pub overflow: bool,
}

/// The input cut to `MAX_INPUT` bytes at a character boundary, and whether it was cut.
pub(super) fn cap_input(s: &str) -> (&str, bool) {
    if s.len() <= MAX_INPUT {
        return (s, false);
    }
    let mut end = MAX_INPUT;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    (s.get(..end).unwrap_or_default(), true)
}

pub(super) fn parse(input: &str) -> Parsed {
    let tok = Tokenizer::new(
        Sink(RefCell::new(Builder::default())),
        TokenizerOpts::default(),
    );
    let queue = BufferQueue::default();
    queue.push_back(StrTendril::from_slice(input));
    while !matches!(tok.feed(&queue), TokenizerResult::Done) {}
    tok.end();
    let b = tok.sink.0.into_inner();
    Parsed {
        dom: b.dom,
        overflow: b.overflow,
    }
}

#[derive(Default)]
struct Builder {
    dom: Dom,
    stack: Vec<usize>,
    overflow: bool,
}

struct Sink(RefCell<Builder>);

impl TokenSink for Sink {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        if let Ok(mut b) = self.0.try_borrow_mut() {
            match token {
                Token::TagToken(tag) => b.tag(tag),
                Token::CharacterTokens(t) => b.text(&t),
                Token::DoctypeToken(_)
                | Token::CommentToken(_)
                | Token::NullCharacterToken
                | Token::EOFToken
                | Token::ParseError(_) => {}
            }
        }
        TokenSinkResult::Continue
    }

    /// Makes `<![CDATA[…]]>` a CDATA section (text), as in XHTML, instead of a bogus comment.
    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        true
    }
}

impl Builder {
    fn current(&self) -> usize {
        self.stack.last().copied().unwrap_or(0)
    }

    fn tag(&mut self, tag: Tag) {
        match tag.kind {
            TagKind::StartTag => self.open(tag),
            TagKind::EndTag => self.close(&tag.name),
        }
    }

    fn open(&mut self, tag: Tag) {
        if self.dom.els.len() >= MAX_ELEMENTS {
            self.overflow = true;
            return;
        }
        let name = tag.name.to_string();
        let leaf = tag.self_closing || VOID.contains(&name.as_str());
        let attrs = tag
            .attrs
            .into_iter()
            .map(|a| (a.name.local.to_string(), a.value.to_string()))
            .collect();
        let id = self.dom.els.len();
        self.dom.els.push(El {
            name,
            attrs,
            kids: Vec::new(),
        });
        let parent = self.current();
        if let Some(p) = self.dom.els.get_mut(parent) {
            p.kids.push(Kid::El(id));
        }
        if !leaf {
            self.stack.push(id);
        }
    }

    /// Closes up to the nearest open element of the same name; an unmatched end tag is ignored.
    fn close(&mut self, name: &str) {
        let floor = self.stack.len().saturating_sub(CLOSE_WINDOW);
        let hit = (floor..self.stack.len())
            .rev()
            .find(|&i| self.stack.get(i).is_some_and(|&e| self.dom.name(e) == name));
        if let Some(i) = hit {
            self.stack.truncate(i);
        }
    }

    fn text(&mut self, t: &str) {
        let cur = self.current();
        let Some(el) = self.dom.els.get_mut(cur) else {
            return;
        };
        if let Some(Kid::Text(last)) = el.kids.last_mut() {
            last.push_str(t);
        } else {
            el.kids.push(Kid::Text(t.to_string()));
        }
    }
}
