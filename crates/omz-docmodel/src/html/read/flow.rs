//! Collects blocks and the inline run between them; runs become textblocks with browser-like whitespace rules.
use crate::model::{Mark, Node};
use serde_json::Map;
use std::mem;

pub(super) enum Item {
    Text {
        text: String,
        marks: Vec<Mark>,
        keep: bool,
    },
    Node(Node),
}

pub(super) struct Flow {
    /// The textblock an inline run is wrapped in.
    template: Node,
    /// The flow belongs to a real `<p>`/`<hN>`: it yields at least one textblock, whitespace-only runs included.
    explicit: bool,
    pub blocks: Vec<Node>,
    run: Vec<Item>,
}

flag! {
    /// Whether whitespace is kept as written or folds like a browser's.
    pub(super) enum Whitespace { Keep, Collapse }
}

impl Flow {
    pub(super) fn container() -> Flow {
        Flow {
            template: Node::element("paragraph", Map::new(), Vec::new()),
            explicit: false,
            blocks: vec![],
            run: vec![],
        }
    }

    pub(super) fn textblock(template: Node) -> Flow {
        Flow {
            template,
            explicit: true,
            blocks: Vec::new(),
            run: Vec::new(),
        }
    }

    /// Adds text; collapsible whitespace (`keep == false`) folds like a browser's.
    pub(super) fn text(&mut self, raw: &str, marks: &[Mark], keep: Whitespace) {
        if keep == Whitespace::Keep {
            self.run.push(Item::Text {
                text: raw.to_string(),
                marks: marks.to_vec(),
                keep: keep == Whitespace::Keep,
            });
            return;
        }
        let mut text = collapse(raw);
        if text.starts_with(' ') && self.at_line_start() {
            text.remove(0);
        }
        if !text.is_empty() {
            self.run.push(Item::Text {
                text,
                marks: marks.to_vec(),
                keep: keep == Whitespace::Keep,
            });
        }
    }

    pub(super) fn inline(&mut self, node: Node) {
        self.run.push(Item::Node(node));
    }

    pub(super) fn block(&mut self, node: Node) {
        self.flush();
        self.blocks.push(node);
    }

    pub(super) fn extend(&mut self, nodes: Vec<Node>) {
        self.flush();
        self.blocks.extend(nodes);
    }

    /// Ends the inline run: it becomes one textblock unless it is empty (or blank outside a real textblock).
    pub(super) fn flush(&mut self) {
        let mut run = mem::take(&mut self.run);
        trim_end(&mut run);
        if matches!(run.last(), Some(Item::Node(n)) if n.kind == "hardBreak") {
            run.pop();
        }
        if run.is_empty() || (!self.explicit && is_blank(&run)) {
            return;
        }
        let mut block = self.template.clone();
        block.content = run.into_iter().filter_map(Item::into_node).collect();
        self.blocks.push(block);
    }

    pub(super) fn finish(mut self) -> Vec<Node> {
        self.flush();
        if self.explicit && self.blocks.is_empty() {
            self.blocks.push(self.template);
        }
        self.blocks
    }

    fn at_line_start(&self) -> bool {
        match self.run.last() {
            None => true,
            Some(Item::Node(n)) => n.kind == "hardBreak",
            Some(Item::Text { text, .. }) => text.ends_with(|c: char| c.is_ascii_whitespace()),
        }
    }
}

impl Item {
    fn into_node(self) -> Option<Node> {
        match self {
            Item::Text { text, marks, .. } => (!text.is_empty()).then(|| Node::text(&text, marks)),
            Item::Node(n) => Some(n),
        }
    }
}

/// Runs of HTML whitespace (space, tab, LF, CR, FF) become one space; NBSP and other spaces stay.
pub(super) fn collapse(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut space = false;
    for c in raw.chars() {
        if c.is_ascii_whitespace() {
            space = true;
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    if space {
        out.push(' ');
    }
    out
}

fn trim_end(run: &mut Vec<Item>) {
    while let Some(Item::Text {
        text, keep: false, ..
    }) = run.last_mut()
    {
        let len = text
            .trim_end_matches(|c: char| c.is_ascii_whitespace())
            .len();
        text.truncate(len);
        if !text.is_empty() {
            return;
        }
        run.pop();
    }
}

fn is_blank(run: &[Item]) -> bool {
    run.iter().all(
        |i| matches!(i, Item::Text { text, .. } if text.chars().all(|c| c.is_ascii_whitespace())),
    )
}
