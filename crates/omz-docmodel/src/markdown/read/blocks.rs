// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Finished textblocks and leaf blocks: paragraphs (split around images), math blocks, headings, code, quotes.
use super::nodes::paragraph;
use crate::model::Node;
use pulldown_cmark::{Alignment, BlockQuoteKind};
use serde_json::{Map, Value};
use std::mem;

flag! {
    /// Whether a paragraph holding one no-break space reads as an empty paragraph.
    pub(super) enum Nbsp { Empty, Kept }
}

/// A paragraph's inline nodes as blocks: a lone `$$…$$` is a math block, images split it into blocks.
pub(super) fn para_blocks(nodes: Vec<Node>, nbsp: Nbsp) -> Vec<Node> {
    if nbsp == Nbsp::Empty
        && matches!(nodes.as_slice(), [n] if n.text.as_deref() == Some("\u{a0}") && n.marks.is_empty())
    {
        return vec![paragraph(Vec::new())];
    }
    if let Some(latex) = lone_display(&nodes) {
        return vec![code_like("mathBlock", Map::new(), &latex)];
    }
    if !nodes.iter().any(|n| n.kind == "image") {
        return vec![paragraph(inline_math(nodes))];
    }
    let mut out = Vec::new();
    let mut run = Vec::new();
    for n in nodes {
        if n.kind != "image" {
            run.push(n);
            continue;
        }
        push_run(&mut out, mem::take(&mut run));
        out.push(n);
    }
    push_run(&mut out, run);
    out
}

fn push_run(out: &mut Vec<Node>, run: Vec<Node>) {
    let blank = run
        .iter()
        .all(|n| n.is_text() && n.text.as_deref().is_none_or(|t| t.trim().is_empty()));
    if !blank {
        out.push(paragraph(inline_math(run)));
    }
}

fn lone_display(nodes: &[Node]) -> Option<String> {
    let mut found = None;
    for n in nodes {
        match n.kind.as_str() {
            "__display" if found.is_none() => found = n.attr_str("latex").map(String::from),
            "text" if n.text.as_deref().is_some_and(|t| t.trim().is_empty()) => {}
            _ => return None,
        }
    }
    found.map(|l| {
        let l = l.strip_prefix('\n').unwrap_or(&l);
        l.strip_suffix('\n').unwrap_or(l).to_string()
    })
}

/// Display math inside running text becomes inline math.
pub(super) fn inline_math(nodes: Vec<Node>) -> Vec<Node> {
    nodes
        .into_iter()
        .map(|mut n| {
            if n.kind == "__display" {
                n.kind = "math".into();
            }
            n
        })
        .collect()
}

pub(super) fn heading(level: u8, nodes: Vec<Node>) -> Node {
    let mut attrs = Map::new();
    attrs.insert("level".into(), Value::from(level));
    Node::element("heading", attrs, inline_math(nodes))
}

/// A code-content node (`codeBlock`, `mathBlock`, `diagram`) holding `text`.
pub(super) fn code_like(kind: &str, attrs: Map<String, Value>, text: &str) -> Node {
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(text, Vec::new())]
    };
    Node::element(kind, attrs, content)
}

/// A fenced or indented code block: `mermaid` → diagram, `math` → math block.
pub(super) fn code(info: Option<&str>, text: &str) -> Node {
    let text = text.strip_suffix('\n').unwrap_or(text);
    let lang = info.and_then(|i| i.split_whitespace().next()).unwrap_or("");
    match lang {
        "mermaid" => code_like("diagram", Map::new(), text),
        "math" => code_like("mathBlock", Map::new(), text),
        _ => {
            let mut attrs = Map::new();
            if !lang.is_empty() {
                attrs.insert("language".into(), Value::String(lang.to_string()));
            }
            code_like("codeBlock", attrs, text)
        }
    }
}

/// A blockquote; GitHub alerts (`> [!WARNING]`) become panels.
pub(super) fn quote(kind: Option<BlockQuoteKind>, blocks: Vec<Node>) -> Node {
    let Some(k) = kind else {
        return Node::element("blockquote", Map::new(), blocks);
    };
    let panel = match k {
        BlockQuoteKind::Note => "note",
        BlockQuoteKind::Tip => "tip",
        BlockQuoteKind::Important => "info",
        BlockQuoteKind::Warning => "warning",
        BlockQuoteKind::Caution => "error",
    };
    let mut attrs = Map::new();
    attrs.insert("kind".into(), Value::String(panel.into()));
    Node::element("panel", attrs, blocks)
}

/// Raw HTML or a stray directive kept as text: one paragraph, lines joined by hard breaks (past `room` nodes the
/// rest stays one text node).
pub(super) fn literal(text: &str, room: usize) -> Node {
    let text = text.strip_suffix('\n').unwrap_or(text);
    let mut content = Vec::new();
    let mut at = 0;
    for line in text.split('\n') {
        if at > 0 && content.len() + 2 > room {
            append(&mut content, text.get(at - 1..).unwrap_or_default());
            break;
        }
        if at > 0 {
            content.push(Node::element("hardBreak", Map::new(), Vec::new()));
        }
        if !line.is_empty() {
            content.push(Node::text(line, Vec::new()));
        }
        at += line.len() + 1;
    }
    paragraph(content)
}

fn append(content: &mut Vec<Node>, s: &str) {
    match content.last_mut().and_then(|n| n.text.as_mut()) {
        Some(t) => t.push_str(s),
        None => content.push(Node::text(s, Vec::new())),
    }
}

flag! {
    /// A table cell's kind.
    pub(super) enum CellKind { Header, Data }
}

/// A GFM table cell: its paragraphs take the column alignment.
pub(super) fn cell(head: CellKind, align: Alignment, nodes: Vec<Node>) -> Node {
    let mut blocks = para_blocks(nodes, Nbsp::Kept);
    let a = match align {
        Alignment::Left => Some("left"),
        Alignment::Center => Some("center"),
        Alignment::Right => Some("right"),
        Alignment::None => None,
    };
    for b in blocks.iter_mut().filter(|b| b.kind == "paragraph") {
        b.attrs
            .extend(a.map(|a| ("textAlign".to_string(), Value::String(a.into()))));
    }
    Node::element(
        if head == CellKind::Header {
            "tableHeader"
        } else {
            "tableCell"
        },
        Map::new(),
        blocks,
    )
}
