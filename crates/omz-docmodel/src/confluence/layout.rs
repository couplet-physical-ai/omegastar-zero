//! Layouts: `ac:layout` sections and legacy `section`/`column` macros → `columns` (2-3, only directly in `doc`).
use super::cx::{Cx, Fl, Item, node};
use super::macros::{body_el, param};
use super::textblocks::non_empty;
use crate::model::Node;
use serde_json::{Value, json};
use std::ops;

/// `ac:layout-section ac:type` → column widths (percent); unknown types get equal (null) widths.
const SECTION_WIDTHS: &[(&str, &[f64])] = &[
    ("two_equal", &[50.0, 50.0]),
    ("two_left_sidebar", &[33.3, 66.7]),
    ("two_right_sidebar", &[66.7, 33.3]),
    ("three_with_sidebars", &[25.0, 50.0, 25.0]),
    ("three_left_sidebars", &[25.0, 25.0, 50.0]),
    ("three_right_sidebars", &[50.0, 25.0, 25.0]),
];

const BREAKOUT: &[(&str, u8)] = &[("wide", 1), ("full-width", 2), ("full", 2)];

pub(super) fn layout(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let dom = cx.dom;
    let mut out = Vec::new();
    for s in dom.child_els(el) {
        if dom.name(s) == "ac:layout-section" {
            out.extend(section(cx, s, fl));
        } else {
            out.extend(cx.element(s, fl));
        }
    }
    out
}

pub(super) fn orphan_section(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    section(cx, el, fl)
}

/// One `ac:layout-section`: its cells as columns, or their blocks in order when columns cannot hold them.
fn section(cx: &mut Cx<'_>, s: usize, fl: &Fl) -> Vec<Item> {
    let dom = cx.dom;
    let kind = dom.attr(s, "ac:type").unwrap_or("").trim().to_string();
    breakout(cx, dom.attr(s, "ac:breakout-mode"));
    let cells: Vec<usize> = dom
        .child_els(s)
        .filter(|&c| dom.name(c) == "ac:layout-cell")
        .collect();
    let widths = SECTION_WIDTHS
        .iter()
        .find(|(k, _)| *k == kind)
        .map(|(_, w)| *w)
        .filter(|w| w.len() == cells.len());
    let ws: Vec<Option<f64>> = (0..cells.len())
        .map(|i| widths.and_then(|w| w.get(i).copied()))
        .collect();
    columns_or_flat(cx, &cells, &ws, fl, "layout.columns")
}

fn breakout(cx: &mut Cx<'_>, mode: Option<&str>) {
    let level = mode
        .and_then(|m| BREAKOUT.iter().find(|(k, _)| *k == m.trim()))
        .map_or(0, |(_, l)| *l);
    if level > cx.width {
        cx.width = level;
    }
}

/// Columns when there are 2-3 cells directly in `doc`; otherwise each cell's blocks in order (+ lossy).
fn columns_or_flat(
    cx: &mut Cx<'_>,
    cells: &[usize],
    widths: &[Option<f64>],
    fl: &Fl,
    name: &str,
) -> Vec<Item> {
    let fits = (2..=3).contains(&cells.len());
    if fits && fl.at_doc {
        let inner = fl.nest(2);
        let cols: Vec<Node> = cells
            .iter()
            .zip(widths)
            .map(|(&c, w)| column(cx, c, &inner, *w))
            .collect();
        let mut columns = node("columns", &[], cols);
        cx.claim(&mut columns);
        return vec![Item::Block(columns)];
    }
    if cells.len() > 3 && fl.at_doc {
        cx.lossy(
            name,
            "more than three columns: the columns were split into rows of two or three",
        );
        return rows(cells.len())
            .into_iter()
            .flat_map(|r| {
                columns_or_flat(cx, cells.get(r).unwrap_or_default(), &[None; 3], fl, name)
            })
            .collect();
    }
    if cells.len() > 3 {
        cx.lossy(
            name,
            "more than three columns: the columns were stacked in order",
        );
    } else if fits {
        cx.lossy(
            "layout.nested",
            "columns inside another block were stacked in order",
        );
    }
    cells
        .iter()
        .flat_map(|&c| cx.items(c, fl))
        .collect::<Vec<_>>()
}

/// `n` (> 3) cells as rows of two or three, as even as possible.
fn rows(n: usize) -> Vec<ops::Range<usize>> {
    let count = n.div_ceil(3);
    let mut out = Vec::with_capacity(count);
    let mut start = 0;
    for i in 0..count {
        let len = n / count + usize::from(i < n % count);
        out.push(start..start + len);
        start += len;
    }
    out
}

fn column(cx: &mut Cx<'_>, cell: usize, fl: &Fl, width: Option<f64>) -> Node {
    let blocks = non_empty(cx.blocks_of(cell, fl));
    node(
        "column",
        &[("width", width.map_or(Value::Null, |w| json!(w)))],
        blocks,
    )
}

/// Legacy `section` macro: its `column` macros become columns (widths from `NN%`; px widths dropped).
pub(super) fn section_macro(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(body) = body_el(cx, el) else {
        return Vec::new();
    };
    let dom = cx.dom;
    let is_col = |c: usize| {
        dom.name(c) == "ac:structured-macro"
            && dom
                .attr(c, "ac:name")
                .is_some_and(|n| n.eq_ignore_ascii_case("column"))
    };
    let cols: Vec<usize> = dom.child_els(body).filter(|&c| is_col(c)).collect();
    let mut px = false;
    let widths: Vec<Option<f64>> = cols
        .iter()
        .map(|&c| percent(param(cx, c, "width"), &mut px))
        .collect();
    if px {
        cx.lossy("column.width", "column widths in pixels were dropped");
    }
    let bodies: Vec<usize> = cols.iter().filter_map(|&c| body_el(cx, c)).collect();
    let mut out = if bodies.len() == cols.len() {
        columns_or_flat(cx, &bodies, &widths, fl, "section.columns")
    } else {
        bodies.iter().flat_map(|&b| cx.items(b, fl)).collect()
    };
    for k in dom.child_els(body).filter(|&c| !is_col(c)) {
        out.extend(cx.element(k, fl));
    }
    out
}

/// `30%` → 30.0 when it is a width the schema accepts (10-90).
fn percent(raw: Option<String>, px: &mut bool) -> Option<f64> {
    let raw = raw?;
    let raw = raw.trim();
    *px |= raw.ends_with("px");
    let n = raw.strip_suffix('%')?.trim().parse::<f64>().ok()?;
    (10.0..=90.0).contains(&n).then_some(n)
}

/// A `column` macro outside any `section`: its body in place.
pub(super) fn orphan_column(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    cx.lossy("column.orphan", "a column outside a section was unwrapped");
    match body_el(cx, el) {
        Some(b) => cx.items(b, fl),
        None => Vec::new(),
    }
}
