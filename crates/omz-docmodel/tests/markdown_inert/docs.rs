// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Documents with hostile strings in every place `to_markdown` writes text: runs (plain and marked), code spans,
//! inline and block math, atom labels and attributes, directive attributes, headings, list items, cells, alt text.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use serde_json::{Value, json};

pub(crate) const UUID: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";

/// Link targets the URL rule accepts, with characters markdown must escape in a destination.
pub(crate) const HREFS: &[&str] = &[
    "https://x.io/a(b)",
    "https://x.io/?a=1&b=2",
    "https://x.io/&lt;x&gt;",
    "https://x.io/<script>",
    "https://x.io/`x`",
    "https://x.io/\"q\"",
    "https://x.io/[a]",
    "https://www.evil.example/",
    "mailto:a@x.io",
    "/rel/path",
    "#frag",
    "omegastar://page/1",
];

/// Strings handed out in order, cycling (an empty set gives `x`).
pub(crate) struct Strs {
    all: Vec<String>,
    at: usize,
}

impl Strs {
    pub(crate) fn new(all: Vec<String>) -> Strs {
        Strs { all, at: 0 }
    }

    fn any(&mut self) -> String {
        let s = self
            .all
            .get(self.at % self.all.len().max(1))
            .cloned()
            .unwrap_or_else(|| "x".into());
        self.at += 1;
        s
    }

    /// One line, at most `max` UTF-16 units.
    fn fit(&mut self, max: usize) -> String {
        let mut out = String::new();
        for c in self.any().chars().filter(|c| !matches!(c, '\n' | '\r')) {
            if out.encode_utf16().count() + c.len_utf16() > max {
                break;
            }
            out.push(c);
        }
        out
    }

    /// One non-empty line.
    fn line(&mut self) -> String {
        let s = self.fit(120);
        if s.is_empty() { "x".into() } else { s }
    }

    /// Text for `**`/`_`/`~~` spans: markdown moves their edge whitespace out, so there is none.
    fn trimmed(&mut self) -> String {
        let s = self.line().trim().to_string();
        if s.is_empty() { "x".into() } else { s }
    }

    fn href(&mut self) -> &'static str {
        let k = self.at;
        self.at += 1;
        HREFS.get(k % HREFS.len()).copied().unwrap_or("#x")
    }
}

fn t(text: String, marks: Value) -> Value {
    json!({"type": "text", "text": text, "marks": marks})
}

/// Seven consecutive inline positions out of all of them (runs under each mark kind, a code span, math and every
/// atom), starting where the strings are: every position comes up across cases, each document stays small.
pub(crate) fn inline(s: &mut Strs) -> Value {
    let from = s.at % 11;
    let all = every_inline(s);
    Value::Array(
        all.as_array()
            .map_or_default(|a| a.iter().skip(from).take(7).cloned().collect()),
    )
}

fn every_inline(s: &mut Strs) -> Value {
    json!([
        t(s.line(), json!([])),
        {"type": "mention", "attrs": {"label": s.line(), "email": s.line(), "id": UUID}},
        t(s.trimmed(), json!([{"type": "bold"}])),
        {"type": "math", "attrs": {"latex": s.fit(400)}},
        t(s.line(), json!([{"type": "code"}])),
        {"type": "entityLink", "attrs": {"kind": "part", "id": s.line(), "label": s.line()}},
        t(s.line(), json!([{"type": "link", "attrs": {"href": s.href()}}])),
        {"type": "status", "attrs": {"text": s.fit(64), "tone": "info"}},
        t(s.line(), json!([{"type": "underline"}])),
        {"type": "emoji", "attrs": {"char": format!("{}e", s.fit(32).chars().take(8).collect::<String>()), "name": s.fit(64)}},
        t(s.trimmed(), json!([{"type": "italic"}])),
        {"type": "date", "attrs": {"date": "2026-11-13"}},
        t(s.line(), json!([{"type": "textColor", "attrs": {"color": "red"}}])),
        {"type": "pageLink", "attrs": {"pageId": UUID}},
        t(s.line(), json!([{"type": "highlight", "attrs": {"color": "blue"}}, {"type": "superscript"}])),
        t(s.trimmed(), json!([{"type": "strike"}])),
        t(s.line(), json!([])),
    ])
}

fn para(content: Value, align: bool) -> Value {
    let attrs = if align {
        json!({"textAlign": "center"})
    } else {
        json!({})
    };
    json!({"type": "paragraph", "attrs": attrs, "content": content})
}

/// A paragraph that starts like a link reference definition (a link whose code text has `]:`), then `s`.
fn refdef(s: &mut Strs) -> Value {
    let link = json!([{"type": "link", "attrs": {"href": "https://x.io"}}, {"type": "code"}]);
    para(json!([t("]:".into(), link), t(s.line(), json!([]))]), false)
}

fn item(kind: &str, first: Value, more: Vec<Value>) -> Value {
    let attrs = if kind == "taskItem" {
        json!({"checked": true})
    } else {
        json!({})
    };
    let mut content = vec![first];
    content.extend(more);
    json!({"type": kind, "attrs": attrs, "content": content})
}

fn lists(s: &mut Strs) -> Vec<Value> {
    vec![
        json!({"type": "bulletList", "content": [
            item("listItem", para(inline(s), false), vec![para(json!([t(s.line(), json!([]))]), false)]),
            item("listItem", para(inline(s), true), vec![]),
            item("listItem", refdef(s), vec![]),
        ]}),
        json!({"type": "orderedList", "attrs": {"start": 3}, "content": [item("listItem", para(inline(s), false), vec![])]}),
        json!({"type": "taskList", "content": [item("taskItem", para(inline(s), true), vec![])]}),
        json!({"type": "decisionList", "content": [{"type": "decisionItem", "content": inline(s)}]}),
    ]
}

fn containers(s: &mut Strs) -> Vec<Value> {
    vec![
        json!({"type": "blockquote", "content": [para(inline(s), false), refdef(s)]}),
        json!({"type": "panel", "attrs": {"kind": "warning", "emoji": s.fit(32)}, "content": [para(inline(s), false)]}),
        json!({"type": "expand", "attrs": {"title": s.fit(500)}, "content": [para(inline(s), true)]}),
    ]
}

fn cell(kind: &str, content: Value, width: Option<u64>) -> Value {
    json!({"type": kind, "attrs": {"colwidth": width.map(|w| json!([w]))}, "content": [para(content, false)]})
}

fn tables(s: &mut Strs) -> Vec<Value> {
    let row = |cells: Vec<Value>| json!({"type": "tableRow", "content": cells});
    let pipe = vec![
        row(vec![
            cell("tableHeader", inline(s), None),
            cell("tableHeader", json!([t(s.line(), json!([]))]), None),
        ]),
        row(vec![
            cell("tableCell", json!([t(s.line(), json!([]))]), None),
            cell("tableCell", inline(s), None),
        ]),
    ];
    let wide = vec![row(vec![
        cell("tableHeader", inline(s), Some(120)),
        cell("tableCell", inline(s), None),
    ])];
    vec![
        json!({"type": "table", "content": pipe}),
        json!({"type": "table", "content": wide}),
    ]
}

fn leaves(s: &mut Strs) -> Vec<Value> {
    let src = HREFS
        .iter()
        .find(|h| h.starts_with("https"))
        .copied()
        .unwrap_or("https://x.io/");
    vec![
        json!({"type": "codeBlock", "attrs": {"language": "rust", "title": s.fit(200)}, "content": [t(format!("{}\n{}", s.any(), s.any()), json!([]))]}),
        json!({"type": "mathBlock", "content": [t(s.line(), json!([]))]}),
        json!({"type": "image", "attrs": {"src": src, "alt": s.fit(1000), "caption": s.line()}}),
        json!({"type": "image", "attrs": {"src": "https://x.io/a.png", "alt": s.line(), "caption": s.line(), "width": 640}}),
        json!({"type": "file", "attrs": {"blobId": UUID, "name": s.fit(512), "mime": s.fit(255)}}),
        json!({"type": "linkCard", "attrs": {"url": "https://example.com/"}}),
    ]
}

/// A document holding `strings` in every position.
pub(crate) fn doc(strings: Vec<String>) -> Value {
    let mut s = Strs::new(strings);
    let mut blocks = vec![
        para(inline(&mut s), false),
        para(inline(&mut s), true),
        refdef(&mut s),
    ];
    blocks.push(json!({"type": "heading", "attrs": {"level": 2}, "content": inline(&mut s)}));
    blocks.extend(lists(&mut s));
    blocks.extend(containers(&mut s));
    blocks.extend(tables(&mut s));
    blocks.extend(leaves(&mut s));
    json!({"type": "doc", "content": blocks})
}
