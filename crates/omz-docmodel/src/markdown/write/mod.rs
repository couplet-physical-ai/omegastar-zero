// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Doc → markdown: every block renders to lines; containers prefix or fence their children's lines.
mod atoms;
mod code;
mod escape;
mod inert;
mod inline;
mod items;
mod marker;
mod marks;
mod normalize;
mod table;

use super::MarkdownOpts;
use super::PageTitle;
use super::syntax::{self, CONTAINERS};
use crate::markdown::write::inline::Fence;
use crate::model::{Doc, Node};
use inline::Ctx;
use serde_json::Value;

pub(super) fn render(doc: &Doc, opts: &MarkdownOpts<'_>) -> String {
    let mut s = chunks(doc, opts).join("\n\n");
    s.push('\n');
    s
}

/// Each top-level block's markdown: `render` joins them with blank lines.
pub(super) fn chunks(doc: &Doc, opts: &MarkdownOpts<'_>) -> Vec<String> {
    let w = Writer {
        ids: opts.block_ids,
        page_title: opts.page_title,
        fenced: false,
    };
    w.each(doc.blocks())
        .into_iter()
        .map(|lines| lines.join("\n"))
        .collect()
}

#[derive(Clone, Copy)]
struct Writer<'o> {
    ids: bool,
    page_title: Option<PageTitle<'o>>,
    /// Inside a directive container (see `inline::lines`).
    fenced: bool,
}

/// Lists that would merge with an adjacent list of the same family get the other marker.
fn family(n: &Node) -> Option<bool> {
    match n.kind.as_str() {
        "bulletList" | "taskList" => Some(false),
        "orderedList" => Some(true),
        _ => None,
    }
}

fn indented(indent: &str, lines: Vec<String>) -> impl Iterator<Item = String> {
    lines.into_iter().map(move |l| {
        if l.is_empty() {
            l
        } else {
            format!("{indent}{l}")
        }
    })
}

flag! {
    /// Which list markers a list uses: the alternates keep two adjacent lists apart.
    enum Markers { Alt, Main }
}

impl Writer<'_> {
    fn blocks(&self, nodes: &[Node]) -> Vec<String> {
        let mut out = Vec::new();
        for (i, lines) in self.each(nodes).into_iter().enumerate() {
            if i > 0 {
                out.push(String::new());
            }
            out.extend(lines);
        }
        out
    }

    /// The lines of each block (adjacent lists of one family alternate their markers so they stay apart).
    fn each(&self, nodes: &[Node]) -> Vec<Vec<String>> {
        let mut prev: Option<&Node> = None;
        let mut alt = false;
        let mut out = Vec::with_capacity(nodes.len());
        for n in nodes {
            alt = prev.is_some_and(|p| family(p).is_some() && family(p) == family(n)) && !alt;
            out.push(self.block(n, Markers::from(alt)));
            prev = Some(n);
        }
        out
    }

    fn block(&self, n: &Node, alt: Markers) -> Vec<String> {
        if let Some(lines) = marker::block(&n.kind) {
            return lines;
        }
        let id = if self.ids { n.block_id() } else { None };
        let pairs = if n.kind == "table" && !table::simple(n) {
            Vec::new()
        } else {
            atoms::hidden_pairs(n)
        };
        let comment = atoms::comment(&id.into_iter().collect::<Vec<_>>(), &pairs);
        let body = self.body(n, alt);
        if n.kind == "paragraph" && needs_guard(&body) {
            return guarded(
                comment,
                body,
                RawHtml::from(inert::raw_unsafe(&n.content, self.page_title)),
            );
        }
        comment.into_iter().chain(body).collect()
    }

    fn body(&self, n: &Node, alt: Markers) -> Vec<String> {
        match n.kind.as_str() {
            "paragraph" => self.paragraph(n),
            "heading" => vec![self.heading(n)],
            "bulletList" | "orderedList" | "taskList" => self.list(n, alt),
            "blockquote" => self.blocks(&n.content).iter().map(|l| quoted(l)).collect(),
            _ => self.other(n),
        }
    }

    fn other(&self, n: &Node) -> Vec<String> {
        match n.kind.as_str() {
            "codeBlock" | "mathBlock" | "diagram" => code::code(n),
            "horizontalRule" => vec!["---".into()],
            "table" if table::simple(n) => table::gfm(n, self.page_title, Fence::from(self.fenced)),
            "image" => vec![Self::image(n)],
            _ => self.directive(n),
        }
    }

    fn paragraph(&self, n: &Node) -> Vec<String> {
        let lines = inline::lines(
            &n.content,
            Ctx::Para,
            self.page_title,
            Fence::from(self.fenced),
        );
        if lines.is_empty() {
            vec!["&nbsp;".into()]
        } else {
            lines
        }
    }

    fn heading(&self, n: &Node) -> String {
        let level = n
            .attrs
            .get("level")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .clamp(1, 6);
        let hashes = "#".repeat(usize::try_from(level).unwrap_or(1));
        let text = inline::lines(
            &n.content,
            Ctx::Heading,
            self.page_title,
            Fence::from(self.fenced),
        )
        .concat();
        if text.is_empty() {
            hashes
        } else {
            format!("{hashes} {text}")
        }
    }

    fn image(n: &Node) -> String {
        let a = |k: &str| n.attrs.get(k).is_none_or(Value::is_null);
        let one_line = |k: &str| {
            n.attr_str(k)
                .is_none_or(|v| !v.is_empty() && !v.contains(['\n', '\r']))
        };
        let plain = [
            "attachmentId",
            "blobId",
            "width",
            "naturalWidth",
            "naturalHeight",
        ]
        .iter()
        .all(|k| a(k))
            && n.attr_str("align").is_none_or(|x| x == "center")
            && one_line("caption")
            && n.attr_str("alt").is_none_or(|v| !v.contains(['\n', '\r']));
        match n.attr_str("src").filter(|_| plain) {
            Some(src) => {
                code::image_md(n.attr_str("alt").unwrap_or(""), src, n.attr_str("caption"))
            }
            None => atoms::leaf(n).unwrap_or_default(),
        }
    }

    fn directive(&self, n: &Node) -> Vec<String> {
        if let Some(line) = atoms::leaf(n) {
            return vec![line];
        }
        if syntax::name_of(CONTAINERS, &n.kind).is_none() {
            return self.blocks(&n.content);
        }
        let colons = 3 + height(n);
        let mut out = vec![atoms::fence(n, colons)];
        let inner = Writer {
            fenced: true,
            ..*self
        };
        match n.kind.as_str() {
            "decisionList" => out.extend(n.content.iter().flat_map(|d| inner.decision(d))),
            "table" => out.extend(n.content.iter().flat_map(|r| inner.row(r))),
            _ => out.extend(inner.blocks(&n.content)),
        }
        out.push(":".repeat(colons));
        out
    }

    fn row(&self, r: &Node) -> Vec<String> {
        let mut out = vec!["::tr".to_string()];
        out.extend(r.content.iter().flat_map(|c| self.directive(c)));
        out
    }
}

flag! {
    /// Whether a paragraph's text could read as raw HTML.
    enum RawHtml { Unsafe, Safe }
}

/// A paragraph whose first line must not open a line: its comment (or a no-op one) goes in front, unless the text
/// could hold a tag (the line would be raw HTML): then the comment keeps its own line and the guard leads the text.
fn guarded(comment: Option<String>, mut body: Vec<String>, raw_unsafe: RawHtml) -> Vec<String> {
    if raw_unsafe == RawHtml::Unsafe {
        body.first_mut()
            .into_iter()
            .for_each(|l| l.insert_str(0, inert::GUARD));
        return comment.into_iter().chain(body).collect();
    }
    let c = comment.unwrap_or_else(|| atoms::NOOP.into());
    body.first_mut()
        .into_iter()
        .for_each(|l| *l = format!("{c} {l}"));
    body
}

fn quoted(l: &str) -> String {
    if l.is_empty() {
        ">".into()
    } else {
        format!("> {l}")
    }
}

/// Paragraph text that would read as a link reference definition (`[label]:`), e.g. a link whose code ends `]:`.
fn refdef_like(lines: &[String]) -> bool {
    let text = lines.join("\n");
    let mut chars = text.chars().take(1000);
    if chars.next() != Some('[') {
        return false;
    }
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                chars.next();
            }
            '[' => return false,
            ']' => return chars.next() == Some(':'),
            _ => {}
        }
    }
    false
}

/// Text that needs a comment on its first line: a link reference definition lookalike, or a leading marker.
fn needs_guard(lines: &[String]) -> bool {
    refdef_like(lines) || marker::opens_comment(lines)
}

/// Directive-container levels nested inside `n` (fences get one more colon per level).
fn height(n: &Node) -> usize {
    if n.kind == "table" && table::simple(n) {
        return 0;
    }
    n.content
        .iter()
        .map(|c| height(c) + usize::from(is_container(c)))
        .max()
        .unwrap_or(0)
}

fn is_container(c: &Node) -> bool {
    match c.kind.as_str() {
        "table" => !table::simple(c),
        k => syntax::name_of(CONTAINERS, k).is_some(),
    }
}
