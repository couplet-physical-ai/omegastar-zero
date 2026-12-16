// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Tables: GFM pipes when every cell is one plain paragraph, else a `:::table` of `::tr` rows and cell containers.
use super::super::PageTitle;
use super::inline::{self, Ctx};
use crate::markdown::write::inline::Fence;
use crate::model::Node;
use serde_json::Value;

/// True when the table can be a GFM pipe table without losing anything but cell paragraph ids (the reader reads
/// pipe tables wider than `MAX_COLS` as text).
pub(super) fn simple(t: &Node) -> bool {
    let width = t.content.first().map_or(0, |r| r.content.len());
    if width > super::super::scan::MAX_COLS {
        return false;
    }
    let rows_ok = t.content.iter().enumerate().all(|(r, row)| {
        row.content.len() == width
            && row
                .content
                .iter()
                .all(|c| plain_cell(c, HeadCell::from(r == 0)))
    });
    width > 0 && rows_ok && (0..width).all(|col| aligned(t, col))
}

flag! {
    /// A table cell's kind.
    enum HeadCell { Header, Data }
}

fn plain_cell(c: &Node, head: HeadCell) -> bool {
    let kind_ok = c.kind
        == if head == HeadCell::Header {
            "tableHeader"
        } else {
            "tableCell"
        };
    let one = |k: &str| c.attrs.get(k).and_then(Value::as_u64).unwrap_or(1) == 1;
    let none = |k: &str| c.attrs.get(k).is_none_or(Value::is_null);
    let attrs_ok = one("colspan") && one("rowspan") && none("colwidth") && none("background");
    let para_ok = match c.content.as_slice() {
        [p] => {
            p.kind == "paragraph" && p.attrs.get("indent").and_then(Value::as_u64).unwrap_or(0) == 0
        }
        _ => false,
    };
    kind_ok && attrs_ok && para_ok && align_of(c) != Some("justify")
}

fn align_of(c: &Node) -> Option<&str> {
    c.content.first().and_then(|p| p.attr_str("textAlign"))
}

fn aligned(t: &Node, col: usize) -> bool {
    let first = t
        .content
        .first()
        .and_then(|r| r.content.get(col))
        .and_then(align_of);
    t.content
        .iter()
        .all(|r| r.content.get(col).and_then(align_of) == first)
}

/// The pipe table lines.
pub(super) fn gfm(t: &Node, page_title: Option<PageTitle<'_>>, fenced: Fence) -> Vec<String> {
    let row_line = |row: &Node| {
        let cells: Vec<String> = row
            .content
            .iter()
            .map(|c| cell(c, page_title, fenced))
            .collect();
        format!("| {} |", cells.join(" | "))
    };
    let mut out = Vec::with_capacity(t.content.len() + 1);
    let Some(head) = t.content.first() else {
        return out;
    };
    out.push(row_line(head));
    let delims: Vec<&str> = head.content.iter().map(|c| delim(align_of(c))).collect();
    out.push(format!("| {} |", delims.join(" | ")));
    out.extend(t.content.iter().skip(1).map(row_line));
    out
}

fn delim(align: Option<&str>) -> &'static str {
    match align {
        Some("left") => ":--",
        Some("center") => ":-:",
        Some("right") => "--:",
        _ => "---",
    }
}

fn cell(c: &Node, page_title: Option<PageTitle<'_>>, fenced: Fence) -> String {
    let content = c.content.first().map_or(&[][..], |p| &p.content[..]);
    inline::lines(content, Ctx::Cell, page_title, fenced)
        .concat()
        .replace('|', "\\|")
}
