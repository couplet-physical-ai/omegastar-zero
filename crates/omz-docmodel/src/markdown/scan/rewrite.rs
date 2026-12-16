// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The line rewriter: block directives and block-id comments become `<!--sentinel-->` lines, inline directives
//! `'sentinel'`. Code and raw HTML spans (from a first parse) are left as they are.
use super::super::syntax;
use super::{Item, Kind, options, unescape, unescape_kind};
use crate::markdown::syntax::Shortcodes;
use pulldown_cmark::{Event, Parser, Tag};
use std::fmt::Write as _;
use std::mem;

/// The rewritten text, its sentinel table and offset map.
pub(super) struct Rewritten {
    pub text: String,
    pub items: Vec<Item>,
    /// (offset in the output, offset in the input) right after each sentinel.
    pub map: Vec<(usize, usize)>,
}

/// Rewrites `text` with `marker`; item 0 is `first` (the escaped marker).
pub(super) fn rewrite(text: &str, marker: char, first: Item) -> Rewritten {
    let out = String::with_capacity(text.len());
    let (ranges, text_lines) = settled(text);
    let mut w = Rewriter {
        marker,
        ranges,
        text_lines,
        out,
        items: vec![first],
        map: Vec::new(),
    };
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        w.line(line, at);
        at += line.len();
    }
    Rewritten {
        text: w.out,
        items: w.items,
        map: w.map,
    }
}

/// Rounds of the first parse at most: each round reads the directive lines found outside code and raw HTML as blocks,
/// which can bring nested ones out of a span the round before saw (one round per level of such nesting).
const ROUNDS: usize = 8;

/// The first parse's spans as the second sees the text: a block-directive line outside a span is a one-line block
/// (`11. x` after `:::panel` starts a list), redone until settled; lines unsettled after the last round stay text.
fn settled(text: &str) -> (Ranges, Vec<usize>) {
    let lines = directive_lines(text);
    let mut ranges = Ranges::of(text);
    let mut block = vec![false; lines.len()];
    for _ in 0..ROUNDS {
        let mut grew = false;
        for (b, &(content, _)) in block.iter_mut().zip(&lines) {
            if !*b && ranges.at(content).is_none() {
                *b = true;
                grew = true;
            }
        }
        if !grew {
            break;
        }
        ranges = Ranges::of(&as_breaks(text, &lines, &block));
    }
    let late = lines
        .iter()
        .zip(&block)
        .filter(|&(&(at, _), b)| !*b && ranges.at(at).is_none());
    let text_lines = late.map(|(&(at, _), _)| at).collect();
    (ranges, text_lines)
}

/// (offset, length) of the content of each line that is a block directive (a fence or a leaf).
fn directive_lines(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let plen = container_prefix(body).0;
        let content = body.get(plen..).unwrap_or_default();
        if syntax::fence(content).is_some() || syntax::leaf(content).is_some() {
            out.push((at + plen, content.len()));
        }
        at += line.len();
    }
    out
}

/// `text` with the marked lines' content as `_`s: a thematic break of the same length (never a heading underline,
/// never a list item like `* ***`).
fn as_breaks(text: &str, lines: &[(usize, usize)], block: &[bool]) -> String {
    let mut out = text.as_bytes().to_vec();
    for (&(at, len), _) in lines.iter().zip(block).filter(|(_, b)| **b) {
        if let Some(s) = out.get_mut(at..at + len) {
            s.fill(b'_');
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Byte spans of code (true) and raw HTML (false) from a first parse, sorted and disjoint.
struct Ranges(Vec<(usize, usize, bool)>);

impl Ranges {
    fn of(text: &str) -> Ranges {
        let mut v = Vec::new();
        for (ev, r) in Parser::new_ext(text, options()).into_offset_iter() {
            let code = match ev {
                Event::Start(Tag::CodeBlock(_))
                | Event::Code(_)
                | Event::InlineMath(_)
                | Event::DisplayMath(_) => true,
                Event::Start(Tag::HtmlBlock) | Event::InlineHtml(_) => false,
                Event::Start(_)
                | Event::End(_)
                | Event::Text(_)
                | Event::Html(_)
                | Event::FootnoteReference(_)
                | Event::SoftBreak
                | Event::HardBreak
                | Event::Rule
                | Event::TaskListMarker(_) => continue,
            };
            v.push((r.start, r.end, code));
        }
        v.sort_by_key(|x| x.0);
        Ranges(v)
    }

    /// The spans of the text after a line's block-id comment, which the first parse saw as part of an HTML block:
    /// parsed alone behind a letter (so it is inline text), as offsets in the input (`seg` starts at `abs`).
    fn after_comment(seg: &str, abs: usize) -> Ranges {
        let lead = seg.len() - seg.trim_start_matches([' ', '\t']).len();
        let shift = |x: usize| (x + abs + lead).saturating_sub(1);
        let local = Ranges::of(&format!("x{}", seg.get(lead..).unwrap_or_default()));
        Ranges(
            local
                .0
                .into_iter()
                .map(|(s, e, code)| (shift(s), shift(e), code))
                .collect(),
        )
    }

    /// `Some(is_code)` when `pos` lies in a span.
    fn at(&self, pos: usize) -> Option<bool> {
        let i = self.0.partition_point(|r| r.0 <= pos);
        let r = self.0.get(i.checked_sub(1)?)?;
        (pos < r.1).then_some(r.2)
    }

    fn code_overlaps(&self, start: usize, end: usize) -> bool {
        let i = self.0.partition_point(|r| r.1 <= start);
        self.0
            .get(i..)
            .unwrap_or_default()
            .iter()
            .take_while(|r| r.0 < end)
            .any(|r| r.2)
    }
}

struct Rewriter {
    marker: char,
    ranges: Ranges,
    /// Directive lines (content offsets, sorted) the first parse never settled: they stay text.
    text_lines: Vec<usize>,
    out: String,
    items: Vec<Item>,
    map: Vec<(usize, usize)>,
}

flag! {
    /// Which sentinel stands in for a source span.
    enum Sentinel { Block, Inline }
}

flag! {
    /// What comes before a line's content.
    enum Lead { Marker, Plain }
}

impl Rewriter {
    fn line(&mut self, line: &str, at: usize) {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let (plen, after_marker) = container_prefix(body);
        let (prefix, content) = body.split_at(plen);
        self.out.push_str(prefix);
        if !self.block(content, at + plen) {
            self.content(content, at + plen, Lead::from(after_marker));
        }
        if body.len() < line.len() {
            self.out.push('\n');
        }
    }

    fn block(&mut self, content: &str, abs: usize) -> bool {
        if self.ranges.at(abs).is_some() || self.text_lines.binary_search(&abs).is_ok() {
            return false;
        }
        let kind = match syntax::fence(content) {
            Some(Some(dir)) => Kind::Open(dir),
            Some(None) => Kind::Close,
            None => match syntax::leaf(content) {
                Some(dir) => Kind::Leaf(dir),
                None => return false,
            },
        };
        self.sentinel(content, kind, Sentinel::Block, abs + content.len());
        true
    }

    fn content(&mut self, content: &str, abs: usize, after_marker: Lead) {
        let found = if self.ranges.at(abs) == Some(true) {
            None
        } else {
            syntax::carrier(content)
        };
        let Some((carrier, len)) = found else {
            return self.inline(content, abs);
        };
        let (comment, rest) = content.split_at(len);
        if rest.trim().is_empty() && after_marker == Lead::Plain {
            return self.sentinel(
                content,
                Kind::Carrier(carrier),
                Sentinel::Block,
                abs + content.len(),
            );
        }
        self.sentinel(comment, Kind::Carrier(carrier), Sentinel::Inline, abs + len);
        let line = mem::replace(&mut self.ranges, Ranges::after_comment(rest, abs + len));
        self.inline(rest, abs + len);
        self.ranges = line;
    }

    /// Inline directives in one line; a work budget keeps adversarial lines linear (the rest stays text).
    fn inline(&mut self, seg: &str, abs: usize) {
        let mut last = 0;
        let mut from = 0;
        let mut budget = 16 * seg.len() + 65_536;
        while let Some(off) = seg
            .get(from..)
            .unwrap_or_default()
            .find([':', '@', '['])
            .filter(|_| budget > 0)
        {
            let p = from + off;
            from = p + 1;
            let window = window_end(seg, p);
            let Some((dir, len)) = self.directive_at(seg.get(..window).unwrap_or_default(), p, abs)
            else {
                budget = budget.saturating_sub(attempt_cost(seg, p, window));
                continue;
            };
            self.out.push_str(seg.get(last..p).unwrap_or_default());
            self.sentinel(
                seg.get(p..p + len).unwrap_or_default(),
                Kind::Inline(dir),
                Sentinel::Inline,
                abs + p + len,
            );
            last = p + len;
            from = last;
        }
        self.out.push_str(seg.get(last..).unwrap_or_default());
    }

    fn directive_at(&self, seg: &str, p: usize, abs: usize) -> Option<(syntax::Dir, usize)> {
        let before = seg.get(..p).unwrap_or_default();
        let escaped = before.bytes().rev().take_while(|&b| b == b'\\').count() % 2 == 1;
        let glued = before
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric() || c == ':');
        let in_span = self.ranges.at(abs + p).is_some();
        if escaped || in_span {
            return None;
        }
        let at = seg.get(p..).unwrap_or_default();
        let (dir, len) = if at.starts_with(':') {
            syntax::inline(at, Shortcodes::from(!glued))?
        } else {
            syntax::mention_link(at)?
        };
        (!self.ranges.code_overlaps(abs + p, abs + p + len)).then_some((dir, len))
    }

    /// Writes a sentinel for `source`, which ends at input offset `end`.
    fn sentinel(&mut self, source: &str, kind: Kind, block: Sentinel, end: usize) {
        let idx = self.items.len();
        let m = self.marker;
        if block == Sentinel::Block {
            write!(self.out, "<!--{m}{idx}{m}-->").unwrap_or_default();
        } else {
            write!(self.out, "'{m}{idx}{m}'").unwrap_or_default();
        }
        self.map.push((self.out.len(), end));
        let source = unescape(source).into_owned();
        self.items.push(Item {
            source,
            kind: unescape_kind(kind),
            block: block == Sentinel::Block,
        });
    }
}

/// How far a directive starting at `p` may reach (a char boundary).
fn window_end(seg: &str, p: usize) -> usize {
    seg.floor_char_boundary((p + syntax::MAX_SPAN).min(seg.len()))
}

/// What a failed attempt may have scanned: the name, plus the window when a label or attributes followed.
fn attempt_cost(seg: &str, p: usize, window: usize) -> usize {
    let rest = seg.get(p + 1..window).unwrap_or_default();
    let name = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    if rest.get(name..).unwrap_or_default().starts_with(['[', '{']) {
        window - p
    } else {
        name + 1
    }
}

/// Length of the blockquote/list-marker prefix of a line, and whether it ended with a list (or task) marker.
pub(super) fn container_prefix(line: &str) -> (usize, bool) {
    let b = line.as_bytes();
    let mut i = 0;
    let mut after = false;
    loop {
        i += b
            .get(i..)
            .unwrap_or_default()
            .iter()
            .take_while(|c| matches!(c, b' ' | b'\t'))
            .count();
        if b.get(i) == Some(&b'>') {
            i += 1;
            after = false;
            continue;
        }
        match list_marker(b.get(i..).unwrap_or_default()) {
            Some(n) => {
                i += n;
                after = true;
            }
            None => break,
        }
    }
    if after && let Some(n) = task_marker(b.get(i..).unwrap_or_default()) {
        i += n;
        i += b
            .get(i..)
            .unwrap_or_default()
            .iter()
            .take_while(|c| matches!(c, b' ' | b'\t'))
            .count();
    }
    (i, after)
}

/// `-`, `+`, `*` or `1.`/`1)` followed by a space or tab.
fn list_marker(b: &[u8]) -> Option<usize> {
    let digits = b.iter().take(9).take_while(|c| c.is_ascii_digit()).count();
    let n = match b.get(digits) {
        Some(b'.' | b')') if digits > 0 => digits + 1,
        Some(b'-' | b'+' | b'*') if digits == 0 => 1,
        _ => return None,
    };
    matches!(b.get(n), Some(b' ' | b'\t')).then_some(n)
}

fn task_marker(b: &[u8]) -> Option<usize> {
    let ok = matches!(b.get(..3), Some(b"[ ]" | b"[x]" | b"[X]"))
        && matches!(b.get(3), Some(b' ' | b'\t'));
    ok.then_some(3)
}
