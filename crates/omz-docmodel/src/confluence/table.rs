// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Tables: header cells, spans, `colgroup` widths, highlight colours, number column and layout.
use super::NoteKind;
use super::colors;
use super::cx::{Cx, Fl, Item, node, para};
use super::textblocks::non_empty;
use crate::attrs::float_to_u64;
use crate::model::Node;
use serde_json::{Value, json};

const LAYOUTS: &[(&str, &str)] = &[("full-width", "full"), ("full", "full"), ("wide", "wide")];
/// Columns tracked for widths; wider (hostile) tables simply get no `colwidth`.
const MAX_COLS: usize = 2000;

pub(super) fn table(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let inner = fl.nest(3);
    let mut t = Build {
        widths: col_widths(cx, el),
        busy: Vec::new(),
        rows: Vec::new(),
        before: Vec::new(),
        after: Vec::new(),
    };
    let dom = cx.dom;
    for k in dom.child_els(el) {
        match dom.name(k) {
            "tr" => t.row(cx, k, &inner),
            "thead" | "tbody" | "tfoot" => t.section(cx, k, &inner),
            "colgroup" | "col" => {}
            "caption" => t.before.extend(cx.element(k, &inner)),
            _ => t.after.extend(cx.element(k, &inner)),
        }
    }
    let mut out: Vec<Item> = blocks(cx, t.before);
    let after = blocks(cx, t.after);
    if !t.rows.is_empty() {
        let numbered = dom
            .attr(el, "data-number-column")
            .is_some_and(|v| v.trim() == "true");
        let layout = dom
            .attr(el, "data-layout")
            .and_then(|l| LAYOUTS.iter().find(|(k, _)| *k == l))
            .map_or("default", |(_, v)| v);
        let mut table = node(
            "table",
            &[("numbered", json!(numbered)), ("layout", json!(layout))],
            t.rows,
        );
        cx.claim(&mut table);
        out.push(Item::Block(table));
    }
    out.extend(after);
    out
}

fn blocks(cx: &mut Cx<'_>, items: Vec<Item>) -> Vec<Item> {
    cx.group(items, &para(Vec::new()))
        .into_iter()
        .map(Item::Block)
        .collect()
}

struct Build {
    widths: Vec<Option<u64>>,
    /// Rows each column is still covered for by an earlier rowspan.
    busy: Vec<u64>,
    rows: Vec<Node>,
    before: Vec<Item>,
    after: Vec<Item>,
}

impl Build {
    fn section(&mut self, cx: &mut Cx<'_>, sec: usize, fl: &Fl) {
        let dom = cx.dom;
        for k in dom.child_els(sec) {
            if dom.name(k) == "tr" {
                self.row(cx, k, fl);
            } else {
                self.after.extend(cx.element(k, fl));
            }
        }
    }

    fn row(&mut self, cx: &mut Cx<'_>, tr: usize, fl: &Fl) {
        let dom = cx.dom;
        let mut cells = Vec::new();
        let mut col = 0;
        for c in dom.child_els(tr) {
            if !matches!(dom.name(c), "td" | "th") {
                self.after.extend(cx.element(c, fl));
                continue;
            }
            let colspan = int_attr(dom.attr(c, "colspan"), 1000);
            let rowspan = int_attr(dom.attr(c, "rowspan"), 65534);
            let (start, colwidth) = self.place(col, colspan, rowspan);
            col = start.saturating_add(usize::try_from(colspan).unwrap_or(usize::MAX));
            cells.push(cell(cx, c, fl, colspan, rowspan, colwidth));
        }
        self.busy.iter_mut().for_each(|b| *b = b.saturating_sub(1));
        if !cells.is_empty() {
            self.rows.push(node("tableRow", &[], cells));
        }
    }

    /// The first free column from `col`; marks the cell's columns busy for its rows; its `colwidth` if known.
    fn place(&mut self, mut col: usize, colspan: u64, rowspan: u64) -> (usize, Value) {
        while self.busy.get(col).is_some_and(|b| *b > 0) {
            col += 1;
        }
        let end = col.saturating_add(usize::try_from(colspan).unwrap_or(usize::MAX));
        if end > MAX_COLS {
            return (col, Value::Null);
        }
        if self.busy.len() < end {
            self.busy.resize(end, 0);
        }
        self.busy
            .iter_mut()
            .take(end)
            .skip(col)
            .for_each(|b| *b = (*b).max(rowspan));
        let widths: Option<Vec<u64>> = (col..end)
            .map(|i| self.widths.get(i).copied().flatten())
            .collect();
        (col, widths.map_or(Value::Null, |w| json!(w)))
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "each argument is an independent input; a struct would only rename them"
)]
fn cell(cx: &mut Cx<'_>, c: usize, fl: &Fl, colspan: u64, rowspan: u64, colwidth: Value) -> Node {
    let kind = if cx.dom.name(c) == "th" {
        "tableHeader"
    } else {
        "tableCell"
    };
    let background = background(cx, c);
    let content = non_empty(cx.blocks_of(c, fl));
    let attrs = [
        ("colspan", json!(colspan)),
        ("rowspan", json!(rowspan)),
        ("colwidth", colwidth),
        ("background", background),
    ];
    node(kind, &attrs, content)
}

/// `data-highlight-colour` (new editor) or a `highlight-<colour>` class (classic) → the nearest token.
fn background(cx: &mut Cx<'_>, c: usize) -> Value {
    let class = cx.dom.attr(c, "class").and_then(|cl| {
        cl.split_whitespace()
            .find_map(|w| w.strip_prefix("highlight-"))
    });
    let Some(css) = cx.dom.attr(c, "data-highlight-colour").or(class) else {
        return Value::Null;
    };
    match colors::bg_token(css) {
        Some((token, exact)) => {
            if !exact {
                cx.note_once(
                    NoteKind::Lossy,
                    "color.nearest",
                    "colours outside the palette were mapped to the nearest token",
                );
            }
            json!(token)
        }
        None => Value::Null,
    }
}

fn int_attr(v: Option<&str>, max: u64) -> u64 {
    v.and_then(|s| s.trim().parse::<u64>().ok())
        .map_or(1, |n| n.clamp(1, max))
}

/// Pixel widths from `colgroup > col` (`style="width: 220px"` or `width="220"`); percentages are dropped.
fn col_widths(cx: &mut Cx<'_>, el: usize) -> Vec<Option<u64>> {
    let dom = cx.dom;
    let Some(group) = dom.child(el, "colgroup") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut percent = false;
    for col in dom
        .child_els(group)
        .filter(|&c| dom.name(c) == "col")
        .take(MAX_COLS)
    {
        let raw = super::inline::style_get(dom.attr(col, "style"), "width")
            .or_else(|| dom.attr(col, "width"));
        let raw = raw.unwrap_or("").trim();
        percent |= raw.ends_with('%');
        out.push(px(raw));
    }
    if percent {
        cx.note_once(
            NoteKind::Lossy,
            "table.colwidth",
            "percentage column widths were dropped",
        );
    }
    out
}

fn px(raw: &str) -> Option<u64> {
    let n = raw
        .strip_suffix("px")
        .unwrap_or(raw)
        .trim()
        .parse::<f64>()
        .ok()?;
    (n.is_finite() && n >= 1.0).then(|| float_to_u64(n.round().min(10_000.0)))
}
