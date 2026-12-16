//! `canonical.ts` (contract/docs/schema/CANONICAL.md) ported: a small DOM from html5ever's tokenizer,
//! canonicalization, serialization, and the asserted edits golden tests use to name each server difference.
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use std::cell::RefCell;
use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Tree {
    El(El),
    Text(String),
}

#[derive(Clone, Debug, PartialEq, Default)]
pub(crate) struct El {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub kids: Vec<Tree>,
}

const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];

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

/// Both inputs are well-formed serializer output; the root is a nameless element holding the top-level nodes.
pub(crate) fn parse(html: &str) -> El {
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

impl El {
    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    pub(crate) fn has_class(&self, class: &str) -> bool {
        self.attr("class")
            .is_some_and(|c| c.split_ascii_whitespace().any(|x| x == class))
    }
}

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

pub(crate) fn canonicalize(el: El) -> El {
    let actions = el.has_class("os-code-actions");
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

/// `img.ProseMirror-separator`, `svg` and `.os-code-actions > button` go with their subtree.
fn canonical_kid(kid: Tree, in_actions: bool) -> Option<Tree> {
    let Tree::El(e) = kid else { return Some(kid) };
    let separator = e.name == "img" && e.has_class("ProseMirror-separator");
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

pub(crate) fn serialize(el: &El, out: &mut String) {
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

pub(crate) fn html_of(el: &El) -> String {
    let mut out = String::new();
    serialize_el(el, &mut out);
    out
}

/// The canonical form of an HTML string (`canonicalize()` of `canonical.ts`).
pub(crate) fn canonical(html: &str) -> String {
    let mut out = String::new();
    serialize(&canonicalize(parse(html)), &mut out);
    out
}

pub(crate) fn find<'a>(el: &'a mut El, what: &str, pred: &dyn Fn(&El) -> bool) -> &'a mut El {
    find_opt(el, pred).unwrap_or_else(|| panic!("server HTML has no {what}"))
}

pub(crate) fn find_opt<'a>(el: &'a mut El, pred: &dyn Fn(&El) -> bool) -> Option<&'a mut El> {
    if pred(el) {
        return Some(el);
    }
    el.kids.iter_mut().find_map(|k| {
        if let Tree::El(e) = k {
            find_opt(e, pred)
        } else {
            None
        }
    })
}

/// Every element matching `pred`, in document order (not descending into a match).
pub(crate) fn find_all<'a>(el: &'a El, pred: &dyn Fn(&El) -> bool, out: &mut Vec<&'a El>) {
    for kid in &el.kids {
        let Tree::El(e) = kid else { continue };
        if pred(e) {
            out.push(e);
        } else {
            find_all(e, pred, out);
        }
    }
}

pub(crate) fn class(c: &'static str) -> impl Fn(&El) -> bool {
    move |e: &El| e.has_class(c)
}

/// The server writes `name="value"`; the client does not have the attribute.
pub(crate) fn extra_attr(el: &mut El, name: &str, value: &str) {
    let at = el.attrs.iter().position(|(k, _)| k == name);
    let found = at.map(|i| el.attrs.remove(i).1);
    assert_eq!(
        found.as_deref(),
        Some(value),
        "server {name} on <{}>",
        el.name
    );
}

pub(crate) fn swap_attr(el: &mut El, name: &str, server: &str, client: &str) {
    let slot = el.attrs.iter_mut().find(|(k, _)| k == name).map(|(_, v)| v);
    let slot = slot.unwrap_or_else(|| panic!("server <{}> has no {name}", el.name));
    assert_eq!(slot, server, "server {name} on <{}>", el.name);
    *slot = client.to_string();
}

pub(crate) fn swap_text(el: &mut El, server: &str, client: &str) {
    assert_eq!(
        el.kids,
        vec![Tree::Text(server.into())],
        "server text of <{}>",
        el.name
    );
    el.kids = vec![Tree::Text(client.into())];
}

/// The server's element (exactly `server` in canonical form) stands where the client has `client`.
pub(crate) fn swap_el(el: &mut El, server: &str, client: &El) {
    assert_eq!(html_of(el), server, "server markup");
    *el = client.clone();
}

pub(crate) fn golden_el(golden: &El, pred: &dyn Fn(&El) -> bool) -> El {
    let mut g = golden.clone();
    find(&mut g, "golden element", pred).clone()
}

pub(crate) fn first_difference(a: &str, b: &str) -> String {
    let at = a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count();
    let from = a.floor_char_boundary(at.saturating_sub(160));
    let ctx =
        |s: &str| s[from.min(s.len())..s.floor_char_boundary((at + 160).min(s.len()))].to_string();
    format!(
        "first difference at byte {at}:\n server: {}\n golden: {}",
        ctx(a),
        ctx(b)
    )
}

/// CANONICAL.md, "Values the server may differ on": the first cell of each row, in order.
pub(crate) fn canonical_rows(canonical_md: &str) -> Vec<String> {
    let table = canonical_md
        .split("## Values the server may differ on")
        .nth(1)
        .unwrap_or("");
    table
        .lines()
        .skip_while(|l| !l.starts_with('|'))
        .take_while(|l| l.starts_with('|'))
        .skip(2)
        .filter_map(|l| l.split('|').nth(1).map(|c| c.trim().to_string()))
        .collect()
}
