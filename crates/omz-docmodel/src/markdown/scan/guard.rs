// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! pulldown-cmark pads pipe-table rows to the delimiter row's width, so a few kilobytes can ask for millions of
//! cells: this textual pass runs first and defuses too-wide or too-long pipe tables (they read as text).
use super::rewrite::container_prefix;
use crate::validate::MAX_NODES;

/// Widest pipe table (as the HTML reader); the writer uses a `::table` directive beyond it.
pub(crate) const MAX_COLS: usize = 1000;
/// Cells (padded ones included) all pipe tables of a page may have: a valid page holds fewer (2+ nodes a cell).
const CELL_BUDGET: usize = MAX_NODES / 2;

/// `text` with too-wide or too-long pipe tables defused; `None` when nothing had to change.
pub(super) fn tables(text: &str) -> Option<String> {
    let mut g = Guard {
        left: CELL_BUDGET,
        open: None,
        edits: Vec::new(),
    };
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        g.line(line.strip_suffix('\n').unwrap_or(line), at);
        at += line.len();
    }
    (!g.edits.is_empty()).then(|| splice(text, &g.edits))
}

struct Guard {
    left: usize,
    /// Columns of the table whose rows are being counted.
    open: Option<usize>,
    /// (byte offset, text to insert), in order.
    edits: Vec<(usize, String)>,
}

impl Guard {
    fn line(&mut self, body: &str, at: usize) {
        let (plen, _) = container_prefix(body);
        let content = body.get(plen..).unwrap_or_default();
        if let Some(cols) = self.open {
            return self.row(body, content, cols, at);
        }
        let Some(cols) = delimiter_cols(content) else {
            return;
        };
        if cols > MAX_COLS || self.left < 2 * cols {
            self.edits.push((at + plen, "\\".into()));
            return;
        }
        self.left -= 2 * cols;
        self.open = Some(cols);
    }

    /// A line after a delimiter row: a row while it is not blank (counting more is safe, it only cuts earlier).
    fn row(&mut self, body: &str, content: &str, cols: usize, at: usize) {
        if content.trim().is_empty() {
            self.open = None;
        } else if self.left < cols {
            self.edits.push((at, format!("{}\n", quote_prefix(body))));
            self.open = None;
        } else {
            self.left -= cols;
        }
    }
}

/// The blockquote markers a line starts with, so an inserted blank line stays inside the quote.
fn quote_prefix(body: &str) -> &str {
    let lead = body.len() - body.trim_start_matches([' ', '\t', '>']).len();
    let end = body
        .get(..lead)
        .and_then(|s| s.rfind('>'))
        .map_or(0, |i| i + 1);
    body.get(..end).unwrap_or_default()
}

/// Columns of a GFM delimiter row (`| --- | :-: |`), as pulldown-cmark's `scan_table_head` counts them.
fn delimiter_cols(content: &str) -> Option<usize> {
    let b = content.trim_end().as_bytes();
    let b = b.strip_prefix(b"|").map_or(b, |rest| rest);
    let mut cols = 0;
    let mut hyphen = false;
    for &c in b {
        match c {
            b'-' => hyphen = true,
            b' ' | b':' => {}
            b'|' if hyphen => {
                cols += 1;
                hyphen = false;
            }
            _ => return None,
        }
    }
    let piped = content.contains('|');
    let total = cols + usize::from(hyphen);
    (piped && total > 0).then_some(total)
}

fn splice(text: &str, edits: &[(usize, String)]) -> String {
    let mut out = String::with_capacity(text.len() + edits.len() * 4);
    let mut last = 0;
    for (at, s) in edits {
        out.push_str(text.get(last..*at).unwrap_or_default());
        out.push_str(s);
        last = *at;
    }
    out.push_str(text.get(last..).unwrap_or_default());
    out
}
