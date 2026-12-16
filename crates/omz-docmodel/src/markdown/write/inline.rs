// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Inline content → markdown: marks become nested spans whose delimiters are chosen so they really open and close.
//! Whitespace at the edges of `**`/`_`/`~~` spans moves outside them first (markdown cannot express it).
use super::super::PageTitle;
use super::atoms;
use super::escape::{self, Esc, Place};
use super::normalize::{is_break, normalize};
use crate::markdown::write::marks::Near;
use crate::model::{Mark, Node};
use crate::schema::schema;

/// The textblock being written.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Ctx {
    Para,
    Heading,
    Cell,
}

/// Marks written with delimiter runs (the rest are HTML tags or links).
pub(super) const DELIMITED: &[&str] = &["bold", "italic", "strike"];

enum Tree<'a> {
    Leaf(&'a Node),
    Code(String),
    Span(&'a Mark, Vec<Tree<'a>>),
}

enum Part<'a> {
    Text(String),
    Span(&'a Mark, String),
}

struct Writer<'o> {
    esc: Esc,
    ctx: Ctx,
    page_title: Option<PageTitle<'o>>,
}

flag! {
    /// Whether a textblock sits inside a directive container's fence lines.
    pub(super) enum Fence { Inside, Outside }
}

/// The source lines of a textblock (paragraph lines end in `\` when a hard break follows). `fenced`: inside a
/// directive container, whose fence lines join blocks into one paragraph for a first parse, so every `$` is escaped.
pub(super) fn lines(
    nodes: &[Node],
    ctx: Ctx,
    page_title: Option<PageTitle<'_>>,
    fenced: Fence,
) -> Vec<String> {
    let mut nodes = normalize(nodes);
    let mut tail = 0;
    while ctx == Ctx::Para && nodes.last().is_some_and(is_break) {
        nodes.pop();
        tail += 1;
    }
    if nodes.is_empty() {
        return only_breaks(tail);
    }
    let esc = Esc {
        dollar: fenced == Fence::Inside || needs_dollar(&nodes),
    };
    let mut w = Writer {
        esc,
        ctx,
        page_title,
    };
    let groups: Vec<&[Node]> = if ctx == Ctx::Para {
        nodes.split(is_break).collect()
    } else {
        vec![&nodes[..]]
    };
    let last = groups.len().saturating_sub(1);
    let mut out = Vec::with_capacity(groups.len());
    for (k, line) in groups.iter().enumerate() {
        let tree = build(line, &mut Vec::new());
        let mut s = w.seq(
            &tree,
            Edge {
                start: true,
                end: k == last,
                link: false,
                parent: None,
            },
        );
        if k < last {
            s.push('\\');
        }
        out.push(s);
    }
    if let Some(l) = out.last_mut() {
        l.push_str(&"<br>".repeat(tail));
    }
    super::marker::join_breaks(out)
}

/// A paragraph of `n` hard breaks: `\` lines then `<br>` (a lone `<br>` line would be an HTML block,
/// so a single break is written as an empty paragraph).
fn only_breaks(n: usize) -> Vec<String> {
    match n {
        0 | 1 => Vec::new(),
        _ => {
            let mut v = vec!["\\".to_string(); n - 1];
            v.push("<br>".into());
            v
        }
    }
}

/// Literal `$` needs escaping when another `$` (math, text, even inside code) could pair with it.
fn needs_dollar(nodes: &[Node]) -> bool {
    let dollars: usize = nodes
        .iter()
        .filter_map(|n| n.text.as_deref())
        .map(|t| t.matches('$').count())
        .sum();
    dollars >= 2 || nodes.iter().any(|n| n.kind == "math")
}

fn rank(m: &Mark) -> usize {
    schema().mark(&m.kind).map_or(usize::MAX, |(i, _)| i)
}

/// Nests marks into spans, opening first the mark that runs longest (code always innermost).
fn build<'a>(nodes: &'a [Node], open: &mut Vec<&'a Mark>) -> Vec<Tree<'a>> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(node) = nodes.get(i) {
        let best = node
            .marks
            .iter()
            .filter(|m| !open.contains(m))
            .map(|m| (m, run_len(nodes, i, m, open)))
            .max_by(|a, b| a.1.cmp(&b.1).then_with(|| rank(b.0).cmp(&rank(a.0))));
        let Some((m, run)) = best else {
            out.push(Tree::Leaf(node));
            i += 1;
            continue;
        };
        let slice = nodes.get(i..i + run).unwrap_or_default();
        if m.kind == "code" {
            out.push(Tree::Code(
                slice.iter().filter_map(|n| n.text.as_deref()).collect(),
            ));
        } else {
            open.push(m);
            out.push(Tree::Span(m, build(slice, open)));
            open.pop();
        }
        i += run.max(1);
    }
    out
}

/// Consecutive nodes from `i` carrying `m`; a code run also needs identical other marks.
fn run_len(nodes: &[Node], i: usize, m: &Mark, open: &[&Mark]) -> usize {
    let first = nodes.get(i);
    let others = |n: &Node| {
        n.marks
            .iter()
            .filter(|x| x.kind != "code" && !open.contains(x))
            .count()
    };
    let same = |n: &Node| {
        m.kind != "code" || (n.is_text() && first.is_some_and(|f| others(f) == 0 && others(n) == 0))
    };
    nodes
        .get(i..)
        .unwrap_or_default()
        .iter()
        .take_while(|n| n.marks.contains(m) && same(n))
        .count()
}

/// Where a sequence sits: at a line edge, inside link text, directly inside a delimited parent.
#[derive(Clone, Copy)]
struct Edge<'m> {
    start: bool,
    end: bool,
    link: bool,
    parent: Option<&'m str>,
}

flag! {
    /// Whether text sits inside a link.
    enum Linked { Inside, Outside }
}

flag! {
    /// Whether a part ends its line.
    enum End { Line, Mid }
}

flag! {
    /// Whether a part starts its line.
    enum Start { Line, Mid }
}

impl Writer<'_> {
    fn seq(&mut self, items: &[Tree<'_>], edge: Edge<'_>) -> String {
        let last = items.len().saturating_sub(1);
        let mut parts = Vec::with_capacity(items.len());
        for (k, t) in items.iter().enumerate() {
            parts.push(self.part(
                t,
                Start::from(k == 0 && edge.start),
                End::from(k == last && edge.end),
                edge,
            ));
        }
        assemble(&parts, edge)
    }

    fn part<'a>(&mut self, t: &Tree<'a>, start: Start, end: End, edge: Edge<'_>) -> Part<'a> {
        match t {
            Tree::Leaf(n) => Part::Text(self.leaf(n, start, end, Linked::from(edge.link))),
            Tree::Code(text) => Part::Text(code_span(text)),
            Tree::Span(m, kids) => {
                let link = edge.link || m.kind == "link";
                let inner = Edge {
                    start: false,
                    end: false,
                    link,
                    parent: Some(m.kind.as_str()),
                };
                Part::Span(m, self.seq(kids, inner))
            }
        }
    }

    fn leaf(&mut self, n: &Node, start: Start, end: End, link: Linked) -> String {
        if let Some(t) = &n.text {
            let place = Place {
                block_start: start == Start::Line && self.ctx == Ctx::Para,
                ws_start: start == Start::Line,
                ws_end: end == End::Line,
                heading_end: end == End::Line && self.ctx == Ctx::Heading,
                link: link == Linked::Inside,
            };
            return escape::text(t, place, &mut self.esc);
        }
        if is_break(n) {
            return "<br>".into();
        }
        if let Some(md) = super::marker::inline(&n.kind) {
            return md.into();
        }
        atoms::inline(n, self.page_title)
    }
}

/// Joins parts; a span's neighbours outside the sequence count as punctuation (`!`) unless at a line edge.
fn assemble(parts: &[Part<'_>], edge: Edge<'_>) -> String {
    let mut out = String::new();
    for (k, p) in parts.iter().enumerate() {
        match p {
            Part::Text(s) => {
                if s.starts_with('(') && out.ends_with(']') {
                    out.push('\\');
                }
                s.chars()
                    .next()
                    .into_iter()
                    .for_each(|c| escape::unglue(&mut out, c));
                out.push_str(s);
            }
            Part::Span(m, inner) => {
                if m.kind == "link" {
                    unbang(&mut out);
                    escape::unglue(&mut out, '[');
                }
                let prev = out
                    .chars()
                    .next_back()
                    .or(if edge.start { None } else { Some('!') });
                let after = parts.get(k + 1);
                let bold_near = edge.parent == Some("bold")
                    || matches!(after, Some(Part::Span(n, _)) if n.kind == "bold");
                out.push_str(&super::marks::span(
                    m,
                    inner,
                    prev,
                    next_char(after, End::from(edge.end)),
                    Near::from(bold_near),
                ));
            }
        }
    }
    out
}

fn next_char(after: Option<&Part<'_>>, line_end: End) -> Option<char> {
    match after {
        Some(Part::Text(s)) => s.chars().next(),
        None if line_end == End::Line => None,
        Some(Part::Span(..)) | None => Some('!'),
    }
}

/// A literal `!` right before a link would make it an image.
fn unbang(out: &mut String) {
    let slashes = out
        .strip_suffix('!')
        .map(|s| s.bytes().rev().take_while(|&b| b == b'\\').count());
    if slashes.is_some_and(|n| n % 2 == 0) {
        out.insert(out.len() - 1, '\\');
    }
}

/// `` `code` `` with a fence longer than any backtick run inside, padded when it would be trimmed (the reader
/// strips one edge space unless every character is U+0020: a tab or no-break space inside counts as content).
fn code_span(text: &str) -> String {
    let mut longest = 0;
    let mut cur = 0;
    for c in text.chars() {
        cur = if c == '`' { cur + 1 } else { 0 };
        longest = longest.max(cur);
    }
    let fence = "`".repeat(longest + 1);
    let spaced = text.starts_with(' ') && text.ends_with(' ') && !text.bytes().all(|b| b == b' ');
    let pad = text.starts_with('`') || text.ends_with('`') || spaced;
    if pad {
        format!("{fence} {text} {fence}")
    } else {
        format!("{fence}{text}{fence}")
    }
}
