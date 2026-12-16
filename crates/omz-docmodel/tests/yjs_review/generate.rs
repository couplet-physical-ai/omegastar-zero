//! Seeded generator of valid documents: every container nested in every container the schema allows (lists,
//! task/decision lists, blockquotes, panels, expands, tables, 2-3 columns), sometimes down to the depth limit.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use serde_json::{Value, json};

pub(crate) const UUID: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
const WORDS: [&str; 12] = [
    "alpha", "beta", "gamma", "délta", "日本", "x😀y", "omega", "Ship", "it", "now", "a b", "zz",
];
const CONTAINERS: [&str; 9] = [
    "bulletList",
    "orderedList",
    "taskList",
    "blockquote",
    "panel",
    "expand",
    "table",
    "decisionList",
    "bulletList",
];
const LEAVES: [&str; 13] = [
    "paragraph",
    "heading",
    "codeBlock",
    "horizontalRule",
    "image",
    "file",
    "embed",
    "linkCard",
    "toc",
    "childPages",
    "include",
    "mathBlock",
    "diagram",
];

/// xorshift64*: deterministic, so a failing seed is a regression test.
pub(crate) struct Rng(u64);

impl Rng {
    pub(crate) fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    pub(crate) fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    pub(crate) fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }

    pub(crate) fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }

    pub(crate) fn pick<'a>(&mut self, xs: &[&'a str]) -> &'a str {
        xs[self.below(xs.len())]
    }
}

pub(crate) struct Gen {
    pub rng: Rng,
    ids: u32,
    tag: char,
    /// Nesting below the top level, unless a deep spine is drawn.
    pub budget: usize,
}

impl Gen {
    pub(crate) fn new(seed: u64, tag: char) -> Gen {
        Gen {
            rng: Rng::new(seed),
            ids: 0,
            tag,
            budget: 5,
        }
    }

    pub(crate) fn id(&mut self) -> String {
        self.ids += 1;
        format!("{}{:07}x", self.tag, self.ids)
    }

    /// A whole document; one in ten holds a spine of containers down to the depth limit.
    pub(crate) fn doc(&mut self) -> Value {
        let n = 1 + self.rng.below(5);
        let mut blocks: Vec<Value> = (0..n).map(|_| self.top()).collect();
        if self.rng.chance(10) {
            let at = self.rng.below(blocks.len() + 1);
            let bottom = 40 + self.rng.below(7);
            let spine = self.spine(2, bottom);
            blocks.insert(at, spine);
        }
        json!({"type": "doc", "content": blocks})
    }

    fn top(&mut self) -> Value {
        if self.rng.chance(12) {
            self.columns(2)
        } else {
            self.block(2)
        }
    }

    /// One block at `depth` (doc = 1): a container while nesting budget remains, else a leaf block.
    pub(crate) fn block(&mut self, depth: usize) -> Value {
        if depth < 2 + self.budget && depth < 44 && self.rng.chance(45) {
            let kind = self.rng.pick(&CONTAINERS);
            return self.container(kind, depth);
        }
        let kind = self.rng.pick(&LEAVES);
        self.leaf(kind, depth)
    }

    /// Nested containers from `depth` down to `bottom`, then a paragraph.
    fn spine(&mut self, depth: usize, bottom: usize) -> Value {
        if depth >= bottom {
            return self.para(depth);
        }
        let kind = self
            .rng
            .pick(&["blockquote", "panel", "expand", "bulletList", "taskList"]);
        let inner = self.spine(depth + if kind.ends_with("List") { 2 } else { 1 }, bottom);
        match kind {
            "bulletList" | "taskList" => {
                let item = if kind == "bulletList" {
                    "listItem"
                } else {
                    "taskItem"
                };
                let p = self.para(depth + 2);
                let li =
                    json!({"type": item, "attrs": {"blockId": self.id()}, "content": [p, inner]});
                json!({"type": kind, "attrs": {"blockId": self.id()}, "content": [li]})
            }
            _ => json!({"type": kind, "attrs": {"blockId": self.id()}, "content": [inner]}),
        }
    }

    fn blocks(&mut self, depth: usize, max: usize) -> Vec<Value> {
        (0..=self.rng.below(max))
            .map(|_| self.block(depth))
            .collect()
    }

    fn container(&mut self, kind: &str, depth: usize) -> Value {
        let id = self.id();
        let content: Vec<Value> = match kind {
            "bulletList" | "orderedList" => (0..=self.rng.below(3))
                .map(|_| self.item("listItem", depth + 1))
                .collect(),
            "taskList" => (0..=self.rng.below(2))
                .map(|_| self.item("taskItem", depth + 1))
                .collect(),
            "decisionList" => (0..=self.rng.below(2))
                .map(|_| self.decision(depth + 1))
                .collect(),
            "table" => (0..=self.rng.below(3))
                .map(|_| self.row(depth + 1))
                .collect(),
            _ => self.blocks(depth + 1, 3),
        };
        let mut attrs = json!({"blockId": id});
        if kind == "panel" {
            attrs["kind"] = json!(self.rng.pick(&["info", "warning", "tip"]));
        }
        if kind == "orderedList" && self.rng.chance(30) {
            attrs["start"] = json!(3);
        }
        json!({"type": kind, "attrs": attrs, "content": content})
    }

    fn item(&mut self, kind: &str, depth: usize) -> Value {
        let mut content = vec![self.para(depth + 1)];
        if self.rng.chance(50) {
            content.extend(self.blocks(depth + 1, 2));
        }
        let mut attrs = json!({"blockId": self.id()});
        if kind == "taskItem" {
            attrs["checked"] = json!(self.rng.chance(50));
        }
        json!({"type": kind, "attrs": attrs, "content": content})
    }

    fn decision(&mut self, depth: usize) -> Value {
        let state = self.rng.pick(&["decided", "undecided"]);
        json!({"type": "decisionItem", "attrs": {"blockId": self.id(), "state": state}, "content": self.inline(depth + 1)})
    }

    fn row(&mut self, depth: usize) -> Value {
        let cells: Vec<Value> = (0..=self.rng.below(3))
            .map(|_| {
                let kind = if self.rng.chance(25) {
                    "tableHeader"
                } else {
                    "tableCell"
                };
                let mut attrs = json!({});
                if self.rng.chance(20) {
                    attrs["background"] = json!("green");
                }
                json!({"type": kind, "attrs": attrs, "content": self.blocks(depth + 2, 2)})
            })
            .collect();
        json!({"type": "tableRow", "content": cells})
    }

    /// `columns` (top level only, like the schema's `layout` group) with 2-3 columns of nested blocks.
    pub(crate) fn columns(&mut self, depth: usize) -> Value {
        let cols: Vec<Value> = (0..2 + self.rng.below(2))
            .map(|_| json!({"type": "column", "content": self.blocks(depth + 2, 3)}))
            .collect();
        json!({"type": "columns", "attrs": {"blockId": self.id()}, "content": cols})
    }

    pub(crate) fn para(&mut self, depth: usize) -> Value {
        json!({"type": "paragraph", "attrs": {"blockId": self.id()}, "content": self.inline(depth + 1)})
    }
}

impl Gen {
    fn leaf(&mut self, kind: &str, depth: usize) -> Value {
        let id = self.id();
        match kind {
            "paragraph" => self.para(depth),
            "heading" => {
                let level = 1 + self.rng.below(6);
                json!({"type": "heading", "attrs": {"blockId": id, "level": level}, "content": self.inline(depth + 1)})
            }
            "codeBlock" | "mathBlock" | "diagram" => {
                let text = if self.rng.chance(70) {
                    vec![json!({"type": "text", "text": self.words(3)})]
                } else {
                    vec![]
                };
                json!({"type": kind, "attrs": {"blockId": id}, "content": text})
            }
            _ => json!({"type": kind, "attrs": self.leaf_attrs(kind, id)}),
        }
    }

    fn leaf_attrs(&mut self, kind: &str, id: String) -> Value {
        let mut a = match kind {
            "image" => {
                json!({"src": "https://example.com/a.png", "alt": self.words(1), "width": 320})
            }
            "file" => json!({"blobId": UUID, "name": "spec.pdf", "size": self.size()}),
            "embed" => json!({"url": "https://www.youtube.com/watch?v=x", "provider": "youtube"}),
            "linkCard" => json!({"url": "https://example.com/"}),
            "toc" => json!({"maxLevel": 4}),
            "childPages" => json!({"depth": 2}),
            "include" => json!({"pageId": UUID}),
            _ => json!({}),
        };
        a["blockId"] = json!(id);
        a
    }

    /// File sizes up to the largest safe integer (finding 6: never a `BigInt` in Yjs).
    fn size(&mut self) -> u64 {
        if self.rng.chance(30) {
            9_007_199_254_740_991
        } else {
            self.rng.next() % 100_000
        }
    }

    pub(crate) fn words(&mut self, max: usize) -> String {
        let n = 1 + self.rng.below(max);
        (0..n)
            .map(|_| self.rng.pick(&WORDS))
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Inline content at `depth`: marked text runs and every inline atom (atoms carry no marks).
    pub(crate) fn inline(&mut self, _depth: usize) -> Vec<Value> {
        let mut out: Vec<Value> = Vec::new();
        for _ in 0..self.rng.below(5) {
            let v = if self.rng.chance(70) {
                self.text()
            } else {
                self.atom()
            };
            let joins =
                out.last().is_some_and(|l: &Value| l["type"] == "text") && v["type"] == "text";
            if joins {
                out.push(json!({"type": "hardBreak"}));
            }
            out.push(v);
        }
        out
    }

    fn text(&mut self) -> Value {
        let text = self.words(3);
        let mark = match self.rng.below(7) {
            0 => json!([{"type": "bold"}]),
            1 => json!([{"type": "italic"}]),
            2 => json!([{"type": "code"}]),
            3 => json!([{"type": "link", "attrs": {"href": "https://example.com/x"}}]),
            4 => json!([{"type": "bold"}, {"type": "italic"}]),
            _ => json!([]),
        };
        json!({"type": "text", "text": text, "marks": mark})
    }

    fn atom(&mut self) -> Value {
        match self.rng.below(8) {
            0 => json!({"type": "hardBreak"}),
            1 => json!({"type": "mention", "attrs": {"email": "ana@example.com", "label": "Ana"}}),
            2 => json!({"type": "date", "attrs": {"date": "2026-11-13"}}),
            3 => json!({"type": "status", "attrs": {"text": "ok", "tone": "success"}}),
            4 => json!({"type": "emoji", "attrs": {"char": "🚀", "name": "rocket"}}),
            5 => json!({"type": "math", "attrs": {"latex": "x^2"}}),
            6 => json!({"type": "pageLink", "attrs": {"pageId": UUID}}),
            _ => {
                json!({"type": "entityLink", "attrs": {"kind": "po", "id": "17", "label": "PO 17"}})
            }
        }
    }
}
