// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! docs-qa's page shapes (`tests/qa_docs_data_kit/docgen.rs` in the server repo): every text run ends in a space and
//! a third are marked over it; lists, tables of blocks, panels, expands, columns. `lossy_doc` is its round 0 page.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use crate::docgen::Rng;
use serde_json::{Value, json};

const WORDS: [&str; 8] = [
    "alpha", "bravo", "charlie", "delta", "echo", "golf", "kilo", "tango",
];
const MARKS: [&str; 5] = ["bold", "italic", "underline", "strike", "code"];
/// (weight, levels the block needs below it, kind), as docs-qa weighs them.
const BLOCKS: [(usize, usize, &str); 11] = [
    (30, 1, "paragraph"),
    (8, 1, "heading"),
    (4, 1, "codeBlock"),
    (3, 0, "horizontalRule"),
    (10, 3, "bulletList"),
    (6, 3, "orderedList"),
    (6, 3, "taskList"),
    (8, 4, "table"),
    (8, 2, "blockquote"),
    (6, 2, "panel"),
    (4, 2, "expand"),
];
const MAX_DEPTH: usize = 12;

struct Qa {
    r: Rng,
    n: usize,
}

/// A docs-qa style page for `seed` (top blocks at depth 2, columns in two pages of five).
pub(crate) fn doc(seed: u64) -> Value {
    let mut g = Qa {
        r: Rng::new(seed),
        n: 0,
    };
    let mut blocks = g.blocks(2, 2, 5);
    if g.r.chance(40) {
        let at = g.r.below(blocks.len() + 1);
        let cols = g.columns();
        blocks.insert(at, cols);
    }
    json!({"type": "doc", "content": blocks})
}

impl Qa {
    fn id(&mut self) -> String {
        self.n += 1;
        format!("qa{:05}x", self.n)
    }

    fn run(&mut self) -> Value {
        self.n += 1;
        let text = format!(
            "{} {} tq{} ",
            self.r.pick(&WORDS),
            self.r.pick(&WORDS),
            self.n
        );
        if self.r.chance(70) {
            return json!({"type": "text", "text": text});
        }
        json!({"type": "text", "text": text, "marks": [{"type": self.r.pick(&MARKS)}]})
    }

    fn inline(&mut self) -> Vec<Value> {
        (0..=self.r.below(3)).map(|_| self.run()).collect()
    }

    fn para(&mut self) -> Value {
        json!({"type": "paragraph", "attrs": {"blockId": self.id()}, "content": self.inline()})
    }

    fn blocks(&mut self, d: usize, lo: usize, hi: usize) -> Vec<Value> {
        (0..lo + self.r.below(hi - lo + 1))
            .map(|_| self.block(d))
            .collect()
    }

    fn block(&mut self, d: usize) -> Value {
        let fits: Vec<&(usize, usize, &str)> =
            BLOCKS.iter().filter(|b| d + b.1 < MAX_DEPTH).collect();
        let mut k = self.r.below(fits.iter().map(|b| b.0).sum());
        for b in fits {
            if k < b.0 {
                return self.build(b.2, d);
            }
            k -= b.0;
        }
        self.para()
    }

    fn build(&mut self, kind: &str, d: usize) -> Value {
        match kind {
            "paragraph" => self.para(),
            "heading" => {
                let level = 1 + self.r.below(3);
                json!({"type": "heading", "attrs": {"blockId": self.id(), "level": level}, "content": self.inline()})
            }
            "codeBlock" => {
                let text = format!("let {} = {};", self.r.pick(&WORDS), self.r.below(100));
                json!({"type": kind, "attrs": {"blockId": self.id()}, "content": [{"type": "text", "text": text}]})
            }
            "horizontalRule" => json!({"type": kind, "attrs": {"blockId": self.id()}}),
            "bulletList" | "orderedList" => self.list(kind, "listItem", d),
            "taskList" => self.list(kind, "taskItem", d),
            "table" => self.table(d),
            _ => {
                let content = self.blocks(d + 1, 1, 3);
                json!({"type": kind, "attrs": {"blockId": self.id()}, "content": content})
            }
        }
    }

    fn item(&mut self, kind: &str, d: usize) -> Value {
        let mut content = vec![self.para()];
        if self.r.chance(45) && d + 3 < MAX_DEPTH {
            content.extend(self.blocks(d + 1, 1, 2));
        }
        let mut attrs = json!({"blockId": self.id()});
        if kind == "taskItem" {
            attrs["checked"] = json!(self.r.chance(50));
        }
        json!({"type": kind, "attrs": attrs, "content": content})
    }

    fn list(&mut self, kind: &str, item: &str, d: usize) -> Value {
        let items: Vec<Value> = (0..=self.r.below(3))
            .map(|_| self.item(item, d + 1))
            .collect();
        json!({"type": kind, "attrs": {"blockId": self.id()}, "content": items})
    }

    fn table(&mut self, d: usize) -> Value {
        let (rows, cols) = (1 + self.r.below(3), 1 + self.r.below(3));
        let cell = |g: &mut Qa| {
            let content = if g.r.chance(35) {
                g.blocks(d + 3, 1, 2)
            } else {
                vec![g.para()]
            };
            json!({"type": "tableCell", "content": content})
        };
        let rows: Vec<Value> = (0..rows)
            .map(|_| json!({"type": "tableRow", "content": (0..cols).map(|_| cell(self)).collect::<Vec<_>>()}))
            .collect();
        json!({"type": "table", "attrs": {"blockId": self.id()}, "content": rows})
    }

    fn columns(&mut self) -> Value {
        let cols: Vec<Value> = (0..2 + self.r.below(2))
            .map(|_| json!({"type": "column", "content": self.blocks(4, 1, 2)}))
            .collect();
        json!({"type": "columns", "attrs": {"blockId": self.id()}, "content": cols})
    }
}

fn t(text: &str) -> Value {
    json!({"type": "text", "text": text})
}

fn node(kind: &str, id: &str, content: Vec<Value>) -> Value {
    json!({"type": kind, "attrs": {"blockId": id}, "content": content})
}

fn lp(id: &str, content: Vec<Value>) -> Value {
    node("paragraph", id, content)
}

fn lossy_lists() -> Vec<Value> {
    let task = |id: &str, p| json!({"type": "taskItem", "attrs": {"blockId": id, "checked": true}, "content": [p]});
    let nested = node(
        "bulletList",
        "lsnest001",
        vec![node(
            "listItem",
            "lsnest002",
            vec![lp("lsnest003", vec![t("tokls3 nested item")])],
        )],
    );
    let item = node(
        "listItem",
        "lslist002",
        vec![lp("lslist003", vec![t("tokls1 outer item")]), nested],
    );
    let cell = |p: Value| json!({"type": "tableCell", "content": [p]});
    let inner = node(
        "listItem",
        "lscell005",
        vec![lp("lscell006", vec![t("tokls7 in cell list")])],
    );
    let cell_list = json!({"type": "tableCell", "content": [lp("lscell003", vec![t("tokls6 cell head")]),
        node("bulletList", "lscell004", vec![inner])]});
    let row = json!({"type": "tableRow", "content": [cell(lp("lscell001", vec![t("tokls5 plain cell")])), cell_list]});
    vec![
        node("bulletList", "lslist001", vec![item]),
        node(
            "taskList",
            "lstask001",
            vec![task(
                "lstask002",
                lp("lstask003", vec![t("tokls4 done task")]),
            )],
        ),
        node("table", "lstabl001", vec![row]),
    ]
}

fn lossy_containers() -> Vec<Value> {
    let col = |p: Value| json!({"type": "column", "content": [p]});
    let panel = node(
        "panel",
        "lspanl002",
        vec![lp("lspanl003", vec![t("tokls9 panel in column")])],
    );
    let code = node("codeBlock", "lspanl005", vec![t("a\n  b")]);
    vec![
        node(
            "panel",
            "lspanl001",
            vec![lp("lspanl004", vec![t("tokls8 panel text")]), code],
        ),
        node(
            "columns",
            "lscols001",
            vec![
                col(panel),
                col(lp("lscols002", vec![t("tokls10 second column")])),
            ],
        ),
        node(
            "blockquote",
            "lsquot001",
            vec![
                lp("lsquot002", vec![t("tokls11 quoted")]),
                node("codeBlock", "lsquot003", vec![t("fn x() {}")]),
            ],
        ),
    ]
}

/// docs-qa's round 0 page: shapes markdown/HTML read back lossily (edge-space marks, breaks, diagram, math, atoms,
/// cells holding lists) next to plain blocks; textblocks carry tokens `tokls0`..`tokls16`.
pub(crate) fn lossy_doc() -> Value {
    let mention = json!({"type": "mention", "attrs": {"email": "ana@example.com", "label": "Ana"}});
    let date = json!({"type": "date", "attrs": {"date": "2026-11-13"}});
    let bold = json!({"type": "text", "text": " bold ", "marks": [{"type": "bold"}]});
    let mut blocks = vec![
        node("heading", "lshead001", vec![t("tokls0 Title")]),
        lp("lsedge001", vec![t("tokls12 see"), bold, t("here")]),
        lp(
            "lsbrk0001",
            vec![
                t("tokls13 line one"),
                json!({"type": "hardBreak"}),
                t("line two"),
            ],
        ),
        lp(
            "lsatom001",
            vec![t("tokls14 ping "), mention, t(" on "), date],
        ),
        node("diagram", "lsdiag001", vec![t("graph TD\n  A-->B")]),
        node("mathBlock", "lsmath001", vec![t("x^2 + y^2")]),
        lp("lsplain01", vec![t("tokls15 plain paragraph words")]),
    ];
    blocks.extend(lossy_lists());
    blocks.extend(lossy_containers());
    blocks.push(lp("lsplain02", vec![t("tokls16 last paragraph")]));
    json!({"type": "doc", "content": blocks})
}
