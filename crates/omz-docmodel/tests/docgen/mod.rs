//! A small generator of valid documents, driven by the schema's node list (shared by the markdown and merge tests).
#![allow(dead_code, reason = "shared by several test crates; each uses a part")]
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
use omz_docmodel::{Doc, Node, repair};
use serde_json::{Value, json};

pub(crate) struct Rng(u64);

impl Rng {
    pub(crate) fn new(seed: u64) -> Rng {
        Rng(seed | 1)
    }

    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    pub(crate) fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % (n.max(1) as u64)).unwrap_or(0)
    }

    pub(crate) fn pick<T: Clone>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len())].clone()
    }

    pub(crate) fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

const WORDS: &[&str] = &[
    "a",
    "word",
    " ",
    "  ",
    "2 * 3",
    "snake_case",
    "*",
    "_",
    "~",
    "`",
    "[",
    "]",
    "<",
    ">",
    "&",
    "&amp;",
    "$",
    ":",
    "::",
    ":rocket:",
    "#",
    "-",
    "1.",
    "|",
    "\\",
    "!",
    "é",
    "🚀",
    "\u{a0}",
    "{",
    "}",
    "(",
    ")",
    "\"",
    "<u>",
    "<!--",
    ":::",
    ":date[x]",
    "**",
    "__",
    "~~",
    "x.",
    "=",
    "+",
    "\t",
];
const UUID: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
const PERSON: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ac";
const COLORS: &[&str] = &["gray", "red", "blue", "yellow", "pink"];
const HREFS: &[&str] = &[
    "https://x.io/a(b)",
    "mailto:a@x.io",
    "https://x.io/?a=1&b=2",
];
/// Stored percent-encodings must come back as stored, never decoded or double-encoded.
const ENCODED: &[&str] = &[
    "https://x.io/a%C2%A0b",
    "https://x.io/100%25",
    "https://x.io/%25C2%25A0?q=%C2%A0",
];

/// One draw, as `pick(HREFS)` was (k % 3 is the same), so old seeds keep their hrefs three times in four.
fn href(r: &mut Rng) -> &'static str {
    let k = r.below(4 * HREFS.len());
    if k >= 3 * HREFS.len() {
        ENCODED[k % ENCODED.len()]
    } else {
        HREFS[k % HREFS.len()]
    }
}

fn text(r: &mut Rng) -> String {
    let n = 1 + r.below(4);
    (0..n).map(|_| r.pick(WORDS)).collect()
}

fn opt<T: Into<Value>>(r: &mut Rng, v: T) -> Value {
    if r.chance(50) { v.into() } else { Value::Null }
}

fn marks(r: &mut Rng) -> Vec<Value> {
    let link = json!({"type": "link", "attrs": {"href": href(r)}});
    if r.chance(12) {
        return if r.chance(50) {
            vec![json!({"type": "code"})]
        } else {
            vec![link, json!({"type": "code"})]
        };
    }
    let mut out = Vec::new();
    for kind in ["bold", "italic", "strike", "underline"] {
        if r.chance(25) {
            out.push(json!({"type": kind}));
        }
    }
    if r.chance(15) {
        out.push(link);
    }
    if r.chance(10) {
        out.push(json!({"type": r.pick(&["textColor", "highlight"]), "attrs": {"color": r.pick(COLORS)}}));
    }
    if r.chance(10) {
        out.push(json!({"type": r.pick(&["subscript", "superscript"])}));
    }
    out
}

/// A mention stores no address; one with neither id nor label is written as a bare `:mention` (read as text).
fn mention(r: &mut Rng) -> Value {
    let (id, label) = (opt(r, PERSON), opt(r, "Ana [R]"));
    json!({"type": "mention", "attrs": {"id": id, "label": label}})
}

fn atom(r: &mut Rng) -> Value {
    let attrs = match r.below(8) {
        0 => mention(r),
        1 => {
            json!({"type": "pageLink", "attrs": {"pageId": UUID, "targetBlockId": opt(r, "abcdefgh")}})
        }
        2 => {
            json!({"type": "entityLink", "attrs": {"kind": "part", "id": "P-1|2", "label": opt(r, "Bolt \"M8\"")}})
        }
        3 => json!({"type": "date", "attrs": {"date": "2026-11-13"}}),
        4 => {
            json!({"type": "status", "attrs": {"text": r.pick(&["", "In review", "a]b"]), "tone": r.pick(&["neutral", "info"])}})
        }
        5 => json!({"type": "emoji", "attrs": {"char": "🚀", "name": opt(r, "rocket")}}),
        6 => {
            json!({"type": "math", "attrs": {"latex": r.pick(&["x^2", "a $ b", " x", "\\frac{a}{b}", "{", ""])}})
        }
        _ => return json!({"type": "hardBreak"}),
    };
    let mut a = attrs;
    if r.chance(20) {
        a["marks"] = json!([{"type": "bold"}]);
    }
    a
}

pub(crate) fn inline(r: &mut Rng) -> Vec<Value> {
    let n = r.below(6);
    (0..n)
        .map(|_| {
            if r.chance(70) {
                json!({"type": "text", "text": text(r), "marks": marks(r)})
            } else {
                atom(r)
            }
        })
        .collect()
}

fn textblock_attrs(r: &mut Rng) -> Value {
    let align = if r.chance(20) {
        r.pick(&[json!("left"), json!("center"), json!("justify")])
    } else {
        Value::Null
    };
    json!({"textAlign": align, "indent": if r.chance(15) { r.below(9) } else { 0 }})
}

fn para(r: &mut Rng, _: usize) -> Value {
    json!({"type": "paragraph", "attrs": textblock_attrs(r), "content": inline(r)})
}

fn heading(r: &mut Rng, _: usize) -> Value {
    let mut attrs = textblock_attrs(r);
    attrs["level"] = json!(1 + r.below(6));
    json!({"type": "heading", "attrs": attrs, "content": inline(r)})
}

fn item(r: &mut Rng, depth: usize, kind: &str) -> Value {
    let mut content = vec![para(r, depth)];
    content.extend((0..r.below(3)).map(|_| block(r, depth + 1)));
    json!({"type": kind, "attrs": {"checked": r.chance(50)}, "content": content})
}

fn list(r: &mut Rng, depth: usize) -> Value {
    let (kind, item_kind) = r.pick(&[
        ("bulletList", "listItem"),
        ("orderedList", "listItem"),
        ("taskList", "taskItem"),
    ]);
    let items: Vec<Value> = (0..=r.below(3))
        .map(|_| item(r, depth, item_kind))
        .collect();
    let ty = if r.chance(20) {
        json!("a")
    } else {
        Value::Null
    };
    json!({"type": kind, "attrs": {"start": r.pick(&[0, 1, 1, 7, 10]), "type": ty}, "content": items})
}

fn decisions(r: &mut Rng, _: usize) -> Value {
    let items: Vec<Value> = (0..=r.below(3))
        .map(|_| json!({"type": "decisionItem", "attrs": {"state": r.pick(&["decided", "undecided"])}, "content": inline(r)}))
        .collect();
    json!({"type": "decisionList", "content": items})
}

fn container(r: &mut Rng, depth: usize) -> Value {
    let content: Vec<Value> = (0..=r.below(3)).map(|_| block(r, depth + 1)).collect();
    match r.below(3) {
        0 => json!({"type": "blockquote", "content": content}),
        1 => {
            json!({"type": "panel", "attrs": {"kind": r.pick(&["info", "error"]), "emoji": opt(r, "⚠️")}, "content": content})
        }
        _ => {
            json!({"type": "expand", "attrs": {"title": r.pick(&["", "Details", "a \"b\" -->"])}, "content": content})
        }
    }
}

fn code(r: &mut Rng, _: usize) -> Value {
    let body = r.pick(&[
        "fn main() {}",
        "a\n\n  b\n",
        "```\nx",
        "",
        "x^2",
        "- y",
        "$$",
        "\\a\\\\",
        "graph TD",
    ]);
    let content = if body.is_empty() {
        json!([])
    } else {
        json!([{"type": "text", "text": body}])
    };
    match r.below(3) {
        0 => json!({"type": "mathBlock", "content": content}),
        1 => json!({"type": "diagram", "content": content}),
        _ => json!({"type": "codeBlock", "content": content, "attrs": {
            "language": opt(r, "c++"), "title": opt(r, "main.rs \"x\""), "wrap": r.chance(30), "lineNumbers": r.chance(30)}}),
    }
}

fn cell(r: &mut Rng, depth: usize, head: bool, simple: bool) -> Value {
    let kind = if head { "tableHeader" } else { "tableCell" };
    if simple {
        return json!({"type": kind, "content": [{"type": "paragraph", "content": inline(r)}]});
    }
    let content: Vec<Value> = (0..=r.below(2)).map(|_| block(r, depth + 2)).collect();
    let colwidth = if r.chance(30) {
        json!([100, 200])
    } else {
        Value::Null
    };
    json!({"type": kind, "attrs": {"colspan": 1 + r.below(2), "colwidth": colwidth, "background": opt(r, "green")}, "content": content})
}

fn table(r: &mut Rng, depth: usize) -> Value {
    let simple = r.chance(50);
    let (rows, cols) = (1 + r.below(3), 1 + r.below(3));
    let row = |r: &mut Rng, i: usize| {
        let cells: Vec<Value> = (0..cols)
            .map(|_| {
                let head = i == 0 || (!simple && r.chance(20));
                cell(r, depth, head, simple)
            })
            .collect();
        json!({"type": "tableRow", "content": cells})
    };
    let rows: Vec<Value> = (0..rows).map(|i| row(r, i)).collect();
    json!({"type": "table", "attrs": {"numbered": r.chance(20), "layout": r.pick(&["default", "wide"])}, "content": rows})
}

fn leaf(r: &mut Rng, _: usize) -> Value {
    match r.below(8) {
        0 => json!({"type": "horizontalRule"}),
        1 => {
            json!({"type": "image", "attrs": {"src": "https://x.io/a(1).png", "alt": text(r), "caption": opt(r, "Fig \"1\"")}})
        }
        2 => {
            json!({"type": "image", "attrs": {"attachmentId": UUID, "blobId": UUID, "alt": "", "width": opt(r, 640), "align": "wide"}})
        }
        3 => {
            json!({"type": "file", "attrs": {"blobId": UUID, "name": "spec v2.pdf", "size": opt(r, 12), "mime": opt(r, "application/pdf")}})
        }
        4 => {
            json!({"type": "embed", "attrs": {"url": "https://www.youtube.com/watch?v=x", "height": opt(r, 300)}})
        }
        5 => {
            json!({"type": "linkCard", "attrs": {"url": r.pick(&["https://example.com/", "omegastar://page/1"])}})
        }
        6 => json!({"type": "toc", "attrs": {"minLevel": 2, "maxLevel": 4}}),
        _ => {
            json!({"type": r.pick(&["childPages", "include"]), "attrs": {"pageId": UUID, "depth": 2, "targetBlockId": opt(r, "abcdefgh")}})
        }
    }
}

type Gen = fn(&mut Rng, usize) -> Value;
const NESTING: &[Gen] = &[list, container, table];
const FLAT: &[Gen] = &[para, para, heading, decisions, code, leaf];

pub(crate) fn block(r: &mut Rng, depth: usize) -> Value {
    let nest = depth < 3 && r.chance(35);
    let g = if nest { r.pick(NESTING) } else { r.pick(FLAT) };
    g(r, depth)
}

fn columns(r: &mut Rng) -> Value {
    let cols: Vec<Value> = (0..2 + r.below(2))
        .map(|_| json!({"type": "column", "attrs": {"width": opt(r, 33.3)}, "content": [block(r, 2)]}))
        .collect();
    json!({"type": "columns", "content": cols})
}

/// A valid document from `seed` (repair fills ids and normalizes what the generator got loosely right).
pub(crate) fn doc(seed: u64) -> Doc {
    let mut r = Rng(seed | 1);
    let mut blocks: Vec<Value> = (0..=r.below(6)).map(|_| block(&mut r, 1)).collect();
    if r.chance(20) {
        blocks.push(columns(&mut r));
    }
    let node: Node =
        serde_json::from_value(json!({"type": "doc", "content": blocks})).unwrap_or_default();
    repair(node)
}
