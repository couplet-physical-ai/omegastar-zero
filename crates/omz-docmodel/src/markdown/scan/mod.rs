// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Pre-pass: hides directive syntax and block-id comments from pulldown-cmark behind `MARKER index MARKER`
//! sentinels; the input's own `MARKER`s are escaped as item 0, so no character is reserved (PUA-safe).
mod guard;
mod rewrite;

pub(super) use guard::MAX_COLS;

use super::syntax::{Carrier, Dir};
use crate::validate::MAX_TEXT;
use pulldown_cmark::Options;
use std::borrow::Cow;

/// The sentinel delimiter (supplementary private use; any character would do, since occurrences are escaped).
const MARKER: char = '\u{10FFFD}';
/// How a `MARKER` of the input is written: item 0, whose source is the character itself.
const ESCAPED: &str = "\u{10FFFD}0\u{10FFFD}";
/// Inputs are cut here: twice the text a document may hold leaves room for markup.
const MAX_INPUT: usize = 2 * MAX_TEXT;

/// The pulldown-cmark extensions of the dialect.
pub(super) fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM
}

/// What a sentinel stands for.
#[derive(Debug)]
pub(super) enum Kind {
    Open(Dir),
    Close,
    Leaf(Dir),
    Inline(Dir),
    Carrier(Carrier),
    /// A `MARKER` character of the input.
    Literal,
}

#[derive(Debug)]
pub(super) struct Item {
    pub source: String,
    pub kind: Kind,
    /// Written as `<!--sentinel-->` on its own line.
    pub block: bool,
}

impl Item {
    /// Inline directives are written between quotes, so they never glue to a word for emphasis rules.
    fn quoted(&self) -> bool {
        !self.block && !matches!(self.kind, Kind::Literal)
    }
}

/// The rewritten markdown and the sentinel table.
#[derive(Debug)]
pub(super) struct Pre {
    pub text: String,
    pub items: Vec<Item>,
    /// (offset in `text`, offset in the input) after each sentinel; empty when the input itself was changed.
    map: Vec<(usize, usize)>,
    exact: bool,
}

/// A run of text or one sentinel.
#[derive(Debug, PartialEq)]
pub(super) enum Piece<'a> {
    Text(&'a str),
    Item(usize),
}

pub(super) fn prepare(md: &str) -> Pre {
    let cut = md
        .get(..md.floor_char_boundary(MAX_INPUT))
        .unwrap_or_default();
    let text = if cut.contains('\r') {
        cut.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        cut.to_string()
    };
    let text = guard::tables(&text).unwrap_or(text);
    let text = if text.contains(MARKER) {
        text.replace(MARKER, ESCAPED)
    } else {
        text
    };
    let exact = text == md;
    let literal = Item {
        source: MARKER.to_string(),
        kind: Kind::Literal,
        block: false,
    };
    let r = rewrite::rewrite(&text, MARKER, literal);
    Pre {
        text: r.text,
        items: r.items,
        map: r.map,
        exact,
    }
}

/// `s` with escaped markers turned back into the character (directive labels, attributes, sources).
pub(super) fn unescape(s: &str) -> Cow<'_, str> {
    if s.contains(MARKER) {
        Cow::Owned(s.replace(ESCAPED, &MARKER.to_string()))
    } else {
        Cow::Borrowed(s)
    }
}

fn unescape_pairs(pairs: Vec<(String, String)>) -> Vec<(String, String)> {
    pairs
        .into_iter()
        .map(|(k, v)| (unescape(&k).into_owned(), unescape(&v).into_owned()))
        .collect()
}

fn unescape_dir(mut d: Dir) -> Dir {
    d.label = d.label.map(|l| unescape(&l).into_owned());
    d.attrs = unescape_pairs(d.attrs);
    d
}

/// A parsed sentinel with the input's escaped markers restored in every label, attribute and id.
fn unescape_kind(kind: Kind) -> Kind {
    match kind {
        Kind::Open(d) => Kind::Open(unescape_dir(d)),
        Kind::Leaf(d) => Kind::Leaf(unescape_dir(d)),
        Kind::Inline(d) => Kind::Inline(unescape_dir(d)),
        Kind::Carrier(c) => Kind::Carrier(Carrier {
            ids: c.ids.iter().map(|i| unescape(i).into_owned()).collect(),
            attrs: unescape_pairs(c.attrs),
        }),
        k @ (Kind::Close | Kind::Literal) => k,
    }
}

impl Pre {
    /// The input offset of `off` in `text` (outside sentinels); `None` when the pre-pass changed the input itself.
    pub(super) fn original(&self, off: usize) -> Option<usize> {
        if !self.exact {
            return None;
        }
        let i = self.map.partition_point(|&(out, _)| out <= off);
        let (out, input) = i
            .checked_sub(1)
            .and_then(|i| self.map.get(i))
            .copied()
            .unwrap_or((0, 0));
        Some(input + off.checked_sub(out)?)
    }

    /// Splits `s` into text and sentinels.
    pub(super) fn pieces<'a>(&self, s: &'a str) -> Vec<Piece<'a>> {
        let mut out = Vec::new();
        let mut rest = s;
        while let Some((before, idx, after)) = self.next_sentinel(rest) {
            if !before.is_empty() {
                out.push(Piece::Text(before));
            }
            out.push(Piece::Item(idx));
            rest = after;
        }
        if !rest.is_empty() {
            out.push(Piece::Text(rest));
        }
        out
    }

    /// The sentinel `s` starts with and the text after it.
    pub(super) fn leading<'a>(&self, s: &'a str) -> Option<(usize, &'a str)> {
        let (before, idx, after) = self.next_sentinel(s)?;
        before.is_empty().then_some((idx, after))
    }

    /// The next sentinel in `s`: text before it, its index, text after it (an inline one's quotes included).
    fn next_sentinel<'a>(&self, s: &'a str) -> Option<(&'a str, usize, &'a str)> {
        let m = MARKER;
        let mut from = 0;
        while let Some(off) = s.get(from..).unwrap_or_default().find(m) {
            let start = from + off;
            let digits = s.get(start + m.len_utf8()..).unwrap_or_default();
            let n = digits.bytes().take_while(u8::is_ascii_digit).count();
            let tail = digits.get(n..).unwrap_or_default();
            let idx = digits
                .get(..n)
                .unwrap_or_default()
                .parse::<usize>()
                .ok()
                .filter(|&i| i < self.items.len());
            if let (Some(idx), Some(after)) = (idx, tail.strip_prefix(m)) {
                let quoted = self.items.get(idx).is_some_and(Item::quoted);
                let before = s.get(..start).unwrap_or_default();
                let before = if quoted {
                    before.strip_suffix('\'').unwrap_or(before)
                } else {
                    before
                };
                let after = if quoted {
                    after.strip_prefix('\'').unwrap_or(after)
                } else {
                    after
                };
                return Some((before, idx, after));
            }
            from = start + m.len_utf8();
        }
        None
    }

    /// `s` with every sentinel (and the comment wrapping a block sentinel) replaced by its original source.
    pub(super) fn restore(&self, s: &str) -> String {
        if !s.contains(MARKER) {
            return s.to_string();
        }
        let mut out = String::with_capacity(s.len());
        let mut wrapped = false;
        for p in self.pieces(s) {
            match p {
                Piece::Text(t) => out.push_str(if wrapped {
                    t.strip_prefix("-->").unwrap_or(t)
                } else {
                    t
                }),
                Piece::Item(i) => wrapped = self.restore_item(i, &mut out),
            }
        }
        out
    }

    /// Appends item `i`'s source, dropping the `<!--` of a block sentinel; true when that happened.
    fn restore_item(&self, i: usize, out: &mut String) -> bool {
        let Some(item) = self.items.get(i) else {
            return false;
        };
        let wrapped = item.block && out.ends_with("<!--");
        if wrapped {
            out.truncate(out.len() - 4);
        }
        out.push_str(&item.source);
        wrapped
    }

    /// The block sentinel an HTML block consists of.
    pub(super) fn block_item(&self, html: &str) -> Option<&Item> {
        let inner = html.trim().strip_prefix("<!--")?.strip_suffix("-->")?;
        match self.pieces(inner).as_slice() {
            [Piece::Item(i)] => self.items.get(*i).filter(|it| it.block),
            _ => None,
        }
    }
}
