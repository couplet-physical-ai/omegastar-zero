// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Random pages with unread inline elements planted in textblocks; every whole-page write (JSON, markdown, rendered
//! markdown/HTML) of an edited read keeps them byte-identical in Yjs or is refused and writes nothing.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use super::page::{UNREAD, page, state, unread};
use omz_docmodel::{
    Doc, HtmlOpts, MarkdownOpts, WriteSource, check_unread_inline, from_html_onto,
    from_markdown_onto, read_full, render_page, to_markdown_with, validate, write_y_checked,
};
use serde_json::{Value, json};
use std::env;
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

const STEPS: usize = 3;
const WORDS: &[&str] = &[
    "alpha", "beta", "gamma", "delta", "plan", "note", "x", "*", "_", "<", "&", "[", "`", "é",
];
const MARKER: &str = "<!-- os-unknown -->";
const SPAN: &str = "<span class=\"os-unknown\">Content this version cannot show</span>";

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

    pub(crate) fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn word(&mut self) -> &'static str {
        WORDS[self.below(WORDS.len())]
    }
}

/// Builds pages: block ids `g<n>` padded, entityLink labels `@Name<n>` (unique, so a text edit names one atom).
struct Gen {
    rng: Rng,
    n: usize,
}

impl Gen {
    fn id(&mut self) -> String {
        self.n += 1;
        format!("g{:09}", self.n)
    }

    fn doc(&mut self) -> Value {
        let count = 2 + self.rng.below(5);
        let blocks: Vec<Value> = (0..count).map(|_| self.block()).collect();
        json!({"type": "doc", "content": blocks})
    }

    fn block(&mut self) -> Value {
        match self.rng.below(7) {
            0 => {
                json!({"type": "heading", "attrs": {"blockId": self.id(), "level": 2}, "content": self.inline()})
            }
            1 => self.list(),
            2 => {
                json!({"type": "blockquote", "attrs": {"blockId": self.id()}, "content": [self.para()]})
            }
            3 => {
                json!({"type": "codeBlock", "attrs": {"blockId": self.id()}, "content": self.inline()})
            }
            4 => self.table(),
            _ => self.para(),
        }
    }

    fn para(&mut self) -> Value {
        json!({"type": "paragraph", "attrs": {"blockId": self.id()}, "content": self.inline()})
    }

    fn list(&mut self) -> Value {
        let items: Vec<Value> = (0..=self.rng.below(3))
            .map(|_| json!({"type": "listItem", "attrs": {"blockId": self.id()}, "content": [self.para()]}))
            .collect();
        json!({"type": "bulletList", "attrs": {"blockId": self.id()}, "content": items})
    }

    fn table(&mut self) -> Value {
        let cell = |g: &mut Gen| json!({"type": "tableCell", "content": [g.para()]});
        let rows: Vec<Value> = (0..2)
            .map(|_| json!({"type": "tableRow", "content": [cell(self), cell(self)]}))
            .collect();
        json!({"type": "table", "attrs": {"blockId": self.id()}, "content": rows})
    }

    /// Text runs with an unread element planted between some of them.
    fn inline(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        for k in 0..=self.rng.below(3) {
            if (k > 0 || self.rng.chance(20)) && self.rng.chance(45) {
                out.push(self.unread());
            }
            out.push(self.run());
        }
        if self.rng.chance(20) {
            out.push(self.unread());
        }
        out
    }

    fn run(&mut self) -> Value {
        let words: Vec<&str> = (0..=self.rng.below(4)).map(|_| self.rng.word()).collect();
        let text = format!(" {} ", words.join(" "));
        if self.rng.chance(20) {
            return json!({"type": "text", "text": text, "marks": [{"type": "bold"}]});
        }
        json!({"type": "text", "text": text})
    }

    fn unread(&mut self) -> Value {
        self.n += 1;
        match self.rng.below(3) {
            0 => json!({"type": UNREAD[0], "attrs": {"flavor": format!("f{}", self.n)},
                "content": [{"type": "text", "text": "hidden inner"}]}),
            1 => {
                json!({"type": UNREAD[1], "attrs": {"id": format!("p{}", self.n), "label": format!("@Name{}", self.n)}})
            }
            _ => json!({"type": UNREAD[2], "attrs": {"note": format!("d{}", self.n)}}),
        }
    }
}

/// One whole-page write: the next document, the body as sent, and the lossy text it removed (if any).
struct Write {
    next: Doc,
    body: String,
    format: usize,
    removed: Option<String>,
}

impl Write {
    fn source(&self) -> WriteSource<'_> {
        match self.format {
            0 => WriteSource::Json,
            3 => WriteSource::Html(&self.body),
            _ => WriteSource::Markdown(&self.body),
        }
    }
}

pub(crate) fn run(seed: u64) -> Result<(), String> {
    let mut g = Gen {
        rng: Rng::new(seed),
        n: 0,
    };
    let (y, f) = page(&g.doc(), g.rng.chance(50));
    let planted = unread(&y, &f);
    for step in 0..STEPS {
        let w = write(&y, &f, &mut g.rng);
        let tag = format!("seed {seed} step {step} format {}", w.format);
        let s0 = state(&y);
        let refused = save(&y, &f, &w);
        if let Some(e) = refused.as_ref().filter(|e| e.starts_with("DISAGREE")) {
            return Err(format!("{tag}: {e}"));
        }
        match &refused {
            Some(_) if state(&y) != s0 => {
                return Err(format!("{tag}: refused but the page changed"));
            }
            None if unread(&y, &f) != planted => {
                return Err(format!(
                    "{tag}: an unread element changed\nbefore {planted:?}\nafter {:?}\nbody:\n{}",
                    unread(&y, &f),
                    w.body
                ));
            }
            _ => {}
        }
        if let (Some(text), None) = (&w.removed, &refused)
            && still_edited(&y, &f, &w, text)
        {
            return Err(format!(
                "{tag}: removing `{text}` from a kept, edited block was not refused\n{}",
                w.body
            ));
        }
    }
    Ok(())
}

/// The server's write (`write_y_checked`; the check alone must agree): `Some(error)` when refused.
fn save(y: &YDoc, f: &XmlFragmentRef, w: &Write) -> Option<String> {
    let mut txn = y.transact_mut();
    let alone = check_unread_inline(&txn, f, &w.next, w.source())
        .err()
        .map(|e| e.to_string());
    let done = write_y_checked(&mut txn, f, &w.next, w.source())
        .err()
        .map(|e| e.to_string());
    if alone != done {
        return Some(format!(
            "DISAGREE: check {alone:?} vs write_y_checked {done:?}"
        ));
    }
    done
}

/// After an accepted write that removed `text`: the page still shows the atom while `next` kept its block (same id
/// and type) edited. A retyped or dropped block is the holder rule's (kept, reduced), not a refusal.
fn still_edited(y: &YDoc, f: &XmlFragmentRef, w: &Write, text: &str) -> bool {
    let after = read_full(&y.transact(), f);
    let Some(held) = block_with(after.doc.root(), text) else {
        return false;
    };
    let same = |n: &&omz_docmodel::Node| n.kind == held.kind;
    find_id(w.next.root(), held.block_id().unwrap_or(""))
        .filter(same)
        .is_some_and(|n| !plain(n).contains(text))
}

fn block_with<'a>(n: &'a omz_docmodel::Node, text: &str) -> Option<&'a omz_docmodel::Node> {
    if n.content.iter().any(omz_docmodel::Node::is_text) && plain(n).contains(text) {
        return Some(n);
    }
    n.content.iter().find_map(|c| block_with(c, text))
}

fn find_id<'a>(n: &'a omz_docmodel::Node, id: &str) -> Option<&'a omz_docmodel::Node> {
    if n.block_id() == Some(id) {
        return Some(n);
    }
    n.content.iter().find_map(|c| find_id(c, id))
}

fn plain(n: &omz_docmodel::Node) -> String {
    n.content.iter().filter_map(|c| c.text.as_deref()).collect()
}

fn ids() -> MarkdownOpts<'static> {
    MarkdownOpts {
        block_ids: true,
        ..MarkdownOpts::default()
    }
}

/// A random edit of a fresh read, in a random format.
fn write(y: &YDoc, f: &XmlFragmentRef, rng: &mut Rng) -> Write {
    let read = read_full(&y.transact(), f);
    let format = rng.below(4);
    let body = match format {
        0 => serde_json::to_string(&read.doc.to_json()).unwrap_or_default(),
        1 => to_markdown_with(&read.doc, &ids()),
        2 => render_page(&y.transact(), f).markdown(&ids()),
        _ => render_page(&y.transact(), f).html(&HtmlOpts::default()),
    };
    let (body, removed) = edit_body(&body, format, rng);
    let next = match format {
        0 => serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|v| validate(v).ok())
            .unwrap_or(read.doc),
        3 => from_html_onto(&read.doc, &body),
        _ => from_markdown_onto(&read.doc, &body),
    };
    Write {
        next,
        body,
        format,
        removed,
    }
}

/// Word edits, a removed placeholder (a lossy `@Name<n>` or a marker), text moved to the end, or nothing.
fn edit_body(body: &str, format: usize, rng: &mut Rng) -> (String, Option<String>) {
    let mut out = body.to_string();
    let mut removed = None;
    for _ in 0..=rng.below(3) {
        match rng.below(5) {
            0 | 1 => out = word_edit(&out, rng),
            2 => removed = remove_lossy(&mut out, rng).or(removed),
            3 => remove_marker(&mut out, format, rng),
            _ => out = move_word(&out, rng),
        }
    }
    (out, removed)
}

fn word_edit(s: &str, rng: &mut Rng) -> String {
    let w = ["alpha", "beta", "gamma", "delta", "plan", "note"][rng.below(6)];
    let hits: Vec<usize> = s.match_indices(w).map(|(i, _)| i).collect();
    let Some(&at) = hits.get(rng.below(hits.len().max(1))) else {
        return s.to_string();
    };
    let to = if rng.chance(50) {
        w.to_uppercase()
    } else {
        format!("{w} new")
    };
    format!("{}{to}{}", &s[..at], &s[at + w.len()..])
}

fn move_word(s: &str, rng: &mut Rng) -> String {
    let w = ["alpha", "beta", "gamma", "delta"][rng.below(4)];
    let Some(at) = s.find(&format!(" {w} ")) else {
        return s.to_string();
    };
    let rest = format!("{}{}", &s[..at], &s[at + w.len() + 1..]);
    let end = rest[at..].find(['\n', '"']).map_or(rest.len(), |e| at + e);
    format!("{} {w}{}", &rest[..end], &rest[end..])
}

/// Removes one `@Name<n>` (the text of an entityLink without a kind); returns it.
fn remove_lossy(s: &mut String, rng: &mut Rng) -> Option<String> {
    let hits: Vec<usize> = s.match_indices("@Name").map(|(i, _)| i).collect();
    let at = *hits.get(rng.below(hits.len().max(1)))?;
    let len = 5 + s[at + 5..].chars().take_while(char::is_ascii_digit).count();
    let text = s[at..at + len].to_string();
    s.replace_range(at..at + len, "");
    (s.matches(&text).count() == 0).then_some(text)
}

fn remove_marker(s: &mut String, format: usize, rng: &mut Rng) {
    let marker = if format == 3 { SPAN } else { MARKER };
    let hits: Vec<usize> = s.match_indices(marker).map(|(i, _)| i).collect();
    if let Some(&at) = hits.get(rng.below(hits.len().max(1))) {
        s.replace_range(at..at + marker.len(), "");
    }
}

#[test]
#[ignore = "a debug printer for one seed (DD_SEED=…, --nocapture); no assertion"]
fn debug_seed() {
    let seed: u64 = env::var("DD_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut g = Gen {
        rng: Rng::new(seed),
        n: 0,
    };
    let doc = g.doc();
    eprintln!(
        "DOC {}",
        serde_json::to_string_pretty(&doc).unwrap_or_default()
    );
    let (y, f) = page(&doc, g.rng.chance(50));
    let w = write(&y, &f, &mut g.rng);
    let read = read_full(&y.transact(), &f);
    eprintln!(
        "READ {}",
        serde_json::to_string_pretty(&read.doc.to_json()).unwrap_or_default()
    );
    eprintln!("BODY {}\nREMOVED {:?}", w.body, w.removed);
    eprintln!(
        "NEXT {}",
        serde_json::to_string_pretty(&w.next.to_json()).unwrap_or_default()
    );
    eprintln!("SAVE {:?}", save(&y, &f, &w));
    let after = read_full(&y.transact(), &f);
    eprintln!(
        "AFTER {}",
        serde_json::to_string_pretty(&after.doc.to_json()).unwrap_or_default()
    );
}
