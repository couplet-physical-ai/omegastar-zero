// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Tables: rows from thead/tbody/tfoot or bare, `th` → tableHeader, spans, widths from `data-colwidth` or the
//! colgroup (by position in the row; rowspans from earlier rows are not counted), Confluence cell highlights.
use super::flow::Flow;
use super::own::data_attrs;
use super::{Ctx, Reader};
use crate::attrs::float_to_u64;
use crate::html::arena::{Dom, El};
use crate::html::read::Origin;
use crate::html::style;
use crate::model::Node;
use serde_json::{Map, Value};

const SECTIONS: &[&str] = &["thead", "tbody", "tfoot"];
const MAX_COLS: usize = 1000;

pub(super) fn table(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let own = el.attr("data-block-id").is_some();
    read(r, el, el, Origin::from(own), ctx, flow);
}

/// `div.tableWrapper` (ours and the editor's): its attrs and its `table`, whose cells carry their own widths.
pub(super) fn wrapper(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    match r.dom.child_els(el.id).find(|c| c.name == "table") {
        Some(table) => read(r, table, el, Origin::Ours, ctx, flow),
        None => super::block(r, el, ctx, flow),
    }
}

/// `table`'s rows into a table node with `attrs_from`'s `data-*`; foreign tables take widths from the colgroup.
#[expect(
    clippy::too_many_arguments,
    reason = "each argument is an independent input; a struct would only rename them"
)]
fn read(
    r: &mut Reader<'_>,
    el: El<'_>,
    attrs_from: El<'_>,
    own: Origin,
    ctx: &Ctx,
    flow: &mut Flow,
) {
    if !ctx.room(4) {
        return super::block(r, el, ctx, flow);
    }
    let dom = r.dom;
    if let Some(caption) = dom.child_els(el.id).find(|c| c.name == "caption") {
        let blocks = r.blocks_of(caption.id, ctx);
        flow.extend(blocks);
    }
    let widths = if own == Origin::Ours {
        Vec::new()
    } else {
        col_widths(dom, el)
    };
    let mut rows = Vec::new();
    for id in row_sources(r.dom, el) {
        if r.exhausted() {
            break;
        }
        let row = row(r, id, &ctx.deeper(1), &widths);
        rows.extend(row);
    }
    if rows.is_empty() {
        return;
    }
    let node = r.node("table", data_attrs(attrs_from, "table"), rows);
    flow.block(node);
}

/// The `tr` ids of a table, in order; cells sitting directly in the table or a section form one row each run.
fn row_sources(dom: &Dom, table: El<'_>) -> Vec<Row> {
    let mut out = Vec::new();
    for c in dom.child_els(table.id) {
        if SECTIONS.contains(&c.name) {
            out.extend(section_rows(dom, c));
        } else {
            push_row_part(&mut out, c);
        }
    }
    out
}

fn section_rows(dom: &Dom, section: El<'_>) -> Vec<Row> {
    let mut out = Vec::new();
    for c in dom.child_els(section.id) {
        push_row_part(&mut out, c);
    }
    out
}

enum Row {
    Tr(usize),
    Cells(Vec<usize>),
}

fn push_row_part(out: &mut Vec<Row>, c: El<'_>) {
    match c.name {
        "tr" => out.push(Row::Tr(c.id)),
        "td" | "th" => match out.last_mut() {
            Some(Row::Cells(cells)) => cells.push(c.id),
            _ => out.push(Row::Cells(vec![c.id])),
        },
        _ => {}
    }
}

fn row(r: &mut Reader<'_>, src: Row, ctx: &Ctx, widths: &[Option<u64>]) -> Option<Node> {
    let dom = r.dom;
    let cells: Vec<usize> = match src {
        Row::Tr(id) => dom
            .child_els(id)
            .filter(|c| matches!(c.name, "td" | "th"))
            .map(|c| c.id)
            .collect(),
        Row::Cells(ids) => ids,
    };
    let mut col = 0;
    let mut out = Vec::with_capacity(cells.len());
    for id in cells {
        let Some(el) = dom.el(id).filter(|_| !r.exhausted()) else {
            break;
        };
        let node = cell(r, el, ctx, col, widths);
        col += span(&node, "colspan");
        out.push(node);
    }
    if out.is_empty() {
        return None;
    }
    Some(r.node("tableRow", Map::new(), out))
}

fn span(cell: &Node, key: &str) -> usize {
    cell.attrs
        .get(key)
        .and_then(Value::as_u64)
        .map_or(1, |n| usize::try_from(n.clamp(1, 1000)).unwrap_or(1))
}

fn cell(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, col: usize, widths: &[Option<u64>]) -> Node {
    let kind = if el.name == "th" {
        "tableHeader"
    } else {
        "tableCell"
    };
    let mut attrs = data_attrs(el, kind);
    for key in ["colspan", "rowspan"] {
        if let Some(n) = el.attr(key).and_then(|v| v.trim().parse::<u64>().ok()) {
            attrs.insert(key.into(), n.into());
        }
    }
    let colspan = attrs
        .get("colspan")
        .and_then(Value::as_u64)
        .map_or(1, |n| usize::try_from(n.clamp(1, 1000)).unwrap_or(1));
    if !attrs.contains_key("colwidth")
        && let Some(w) = cell_widths(widths, col, colspan).or_else(|| width_attr(el, colspan))
    {
        attrs.insert("colwidth".into(), w);
    }
    if let Some(bg) = highlight(el).filter(|_| !attrs.contains_key("background")) {
        attrs.insert("background".into(), bg.into());
    }
    let content = r.blocks_of(el.id, &ctx.deeper(2));
    r.node(kind, attrs, content)
}

fn cell_widths(widths: &[Option<u64>], col: usize, colspan: usize) -> Option<Value> {
    let ws: Option<Vec<Value>> = widths
        .get(col..col + colspan)?
        .iter()
        .map(|w| w.map(Value::from))
        .collect();
    ws.map(Value::Array)
}

/// Word and older HTML size single cells with `width="312"`.
fn width_attr(el: El<'_>, colspan: usize) -> Option<Value> {
    let px = el
        .attr("width")?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|w| w.is_finite() && *w >= 1.0)?;
    (colspan == 1).then(|| Value::Array(vec![Value::from(float_to_u64(px.round().min(10_000.0)))]))
}

/// Confluence server's `highlight-<colour>` cell classes.
fn highlight(el: El<'_>) -> Option<&'static str> {
    let c = el.class_suffix("highlight-")?;
    let tokens = [
        "gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink",
    ];
    let c = if c == "grey" { "gray" } else { c };
    tokens.into_iter().find(|t| *t == c)
}

/// Column widths in px from `<colgroup><col>` (or bare `<col>`): `data-width`, `width`, or `style="width: Npx"`.
fn col_widths(dom: &Dom, table: El<'_>) -> Vec<Option<u64>> {
    let mut out = Vec::new();
    for c in dom.child_els(table.id) {
        match c.name {
            "colgroup" => dom
                .child_els(c.id)
                .filter(|x| x.name == "col")
                .for_each(|col| push_col(&mut out, col)),
            "col" => push_col(&mut out, c),
            _ => {}
        }
    }
    out
}

fn push_col(out: &mut Vec<Option<u64>>, col: El<'_>) {
    let span = col
        .attr("span")
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, MAX_COLS);
    let width = col_width(col);
    for _ in 0..span.min(MAX_COLS.saturating_sub(out.len())) {
        out.push(width);
    }
}

fn col_width(col: El<'_>) -> Option<u64> {
    let attr = [col.attr("data-width"), col.attr("width")]
        .into_iter()
        .flatten()
        .find_map(|w| w.trim().parse::<f64>().ok());
    let styled = || col.attr("style").and_then(|s| style::parse(s).width);
    let px = attr.or_else(styled)?;
    (px.is_finite() && px >= 1.0).then(|| float_to_u64(px.round().min(10_000.0)))
}
