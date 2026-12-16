//! `canonical.ts` (contract/docs/schema/CANONICAL.md), copied from `tests/html_golden.rs`: a small DOM
//! from html5ever's tokenizer, canonicalization (internals dropped, attributes and classes sorted), serialization.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;
use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
enum Tree {
    El(El),
    Text(String),
}

#[derive(Clone, Debug, PartialEq, Default)]
struct El {
    name: String,
    attrs: Vec<(String, String)>,
    kids: Vec<Tree>,
}

const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];
const DROP_ATTRS: &[&str] = &[
    "as",
    "contenteditable",
    "spellcheck",
    "translate",
    "draggable",
    "data-static",
    "data-node-view-wrapper",
    "data-node-view-content",
    "data-node-view-content-react",
];
const DROP_CLASSES: &[&str] = &["react-renderer", "tiptap", "ProseMirror"];

struct Builder(RefCell<Vec<El>>);

impl TokenSink for Builder {
    type Handle = ();

    fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
        let mut stack = self.0.borrow_mut();
        match token {
            Token::TagToken(t) if t.kind == TagKind::StartTag => {
                let attrs = t
                    .attrs
                    .iter()
                    .map(|a| (a.name.local.to_string(), a.value.to_string()))
                    .collect();
                let el = El {
                    name: t.name.to_string(),
                    attrs,
                    kids: Vec::new(),
                };
                if VOID.contains(&el.name.as_str()) {
                    push(&mut stack, Tree::El(el));
                } else {
                    stack.push(el);
                }
            }
            Token::TagToken(t) => close(&mut stack, &t.name),
            Token::CharacterTokens(s) => push(&mut stack, Tree::Text(s.to_string())),
            Token::DoctypeToken(_)
            | Token::CommentToken(_)
            | Token::NullCharacterToken
            | Token::EOFToken
            | Token::ParseError(_) => {}
        }
        TokenSinkResult::Continue
    }
}

fn push(stack: &mut [El], node: Tree) {
    let Some(top) = stack.last_mut() else { return };
    match (top.kids.last_mut(), node) {
        (Some(Tree::Text(prev)), Tree::Text(t)) => prev.push_str(&t),
        (_, node) => top.kids.push(node),
    }
}

fn close(stack: &mut Vec<El>, name: &str) {
    let open = stack
        .iter()
        .rposition(|e| e.name == name)
        .unwrap_or_else(|| panic!("</{name}> closes nothing"));
    while stack.len() > open.max(1) {
        let done = stack.pop().unwrap_or_default();
        push(stack, Tree::El(done));
    }
}

fn parse(html: &str) -> El {
    let tok = Tokenizer::new(
        Builder(RefCell::new(vec![El::default()])),
        TokenizerOpts::default(),
    );
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(html));
    match tok.feed(&input) {
        TokenizerResult::Done
        | TokenizerResult::Script(())
        | TokenizerResult::EncodingIndicator(_) => {}
    }
    tok.end();
    let mut stack = tok.sink.0.into_inner();
    assert_eq!(
        stack.len(),
        1,
        "unclosed elements: {:?}",
        stack.iter().map(|e| &e.name).collect::<Vec<_>>()
    );
    stack.pop().unwrap_or_default()
}

fn has_class(el: &El, class: &str) -> bool {
    let value = el
        .attrs
        .iter()
        .find(|(k, _)| k == "class")
        .map(|(_, v)| v.as_str());
    value.is_some_and(|c| c.split_ascii_whitespace().any(|x| x == class))
}

fn canonicalize(el: El) -> El {
    let actions = has_class(&el, "os-code-actions");
    let kids = el
        .kids
        .into_iter()
        .filter_map(|k| canonical_kid(k, actions))
        .collect();
    let mut attrs: Vec<(String, String)> = el
        .attrs
        .into_iter()
        .filter_map(|(k, v)| canonical_attr(&k, &v).map(|v| (k, v)))
        .collect();
    attrs.sort();
    El {
        name: el.name,
        attrs,
        kids,
    }
}

fn canonical_kid(kid: Tree, in_actions: bool) -> Option<Tree> {
    let Tree::El(e) = kid else { return Some(kid) };
    let separator = e.name == "img" && has_class(&e, "ProseMirror-separator");
    let dropped = separator || e.name == "svg" || (in_actions && e.name == "button");
    (!dropped).then(|| Tree::El(canonicalize(e)))
}

fn canonical_attr(name: &str, value: &str) -> Option<String> {
    if DROP_ATTRS.contains(&name) {
        return None;
    }
    let out = match name {
        "class" => {
            let mut cls: Vec<&str> = value
                .split_whitespace()
                .filter(|c| !DROP_CLASSES.contains(c))
                .collect();
            cls.sort_unstable();
            cls.join(" ")
        }
        "style" => canonical_style(value),
        _ => return Some(value.to_string()),
    };
    (!out.is_empty()).then_some(out)
}

fn canonical_style(css: &str) -> String {
    let mut decls: Vec<(String, String)> = css
        .split(';')
        .filter_map(|d| d.split_once(':'))
        .map(|(k, v)| {
            (
                k.trim().to_ascii_lowercase(),
                v.split_whitespace().collect::<Vec<_>>().join(" "),
            )
        })
        .filter(|(k, _)| !k.is_empty() && k != "white-space")
        .collect();
    decls.sort();
    decls
        .iter()
        .map(|(k, v)| format!("{k}: {v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn serialize(el: &El, out: &mut String) {
    for kid in &el.kids {
        match kid {
            Tree::Text(t) => out.push_str(&escape(t, false)),
            Tree::El(e) => serialize_el(e, out),
        }
    }
}

fn serialize_el(e: &El, out: &mut String) {
    out.push('<');
    out.push_str(&e.name);
    for (k, v) in &e.attrs {
        write!(out, " {k}=\"{}\"", escape(v, true)).unwrap_or_default();
    }
    out.push('>');
    if !VOID.contains(&e.name.as_str()) {
        serialize(e, out);
        write!(out, "</{}>", e.name).unwrap_or_default();
    }
}

fn escape(s: &str, attr: bool) -> String {
    let s = s
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    if attr { s.replace('"', "&quot;") } else { s }
}

/// `html` in canonical form.
pub(crate) fn canonical(html: &str) -> String {
    let mut out = String::new();
    serialize(&canonicalize(parse(html)), &mut out);
    out
}
