// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Tables as the editor frames them: `div.tableWrapper` (block id, numbered, layout) around a `table` whose
//! `colgroup` and width come from the first row's `colwidth`s (the editor's `tableFrame`, `tableDom.ts`).
use super::W;
use crate::attrs::float_to_u64;
use crate::model::Node;
use serde_json::Value;

/// The editor's `CELL_MIN_WIDTH`.
const MIN_WIDTH: u64 = 48;
/// Most `<col>`s written (the editor's `MAX_COLUMNS`; hostile colspans must not blow up the output).
const MAX_COLS: usize = 1000;
/// The editor's `MAX_COLSPAN`.
const MAX_SPAN: f64 = 1000.0;
/// The widest table painted (px), the editor's `MAX_TABLE_WIDTH`: wider stored widths scale down.
const MAX_TABLE_WIDTH: u64 = 50_000;

pub(super) fn table(w: &mut W<'_>, n: &Node) {
    w.raw("<div class=\"tableWrapper\"");
    w.block_id(n);
    w.data_attrs(n, &[]);
    let cols = fit(columns(n));
    let fixed = cols.iter().all(Option::is_some);
    let total = sum_of(&cols);
    w.raw("><table");
    w.attr(
        "style",
        &format!("{}:{total}px", if fixed { "width" } else { "min-width" }),
    );
    w.raw("><colgroup>");
    for c in cols {
        w.raw("<col");
        match c {
            Some(px) => w.attr("style", &format!("width:{}px", px.max(MIN_WIDTH))),
            None => w.attr("style", &format!("min-width:{MIN_WIDTH}px")),
        }
        w.raw(">");
    }
    w.raw("</colgroup><tbody>");
    w.children(n);
    w.raw("</tbody></table></div>");
}

/// Column widths from the first row (`None` = no width), at most `MAX_COLS`.
fn columns(n: &Node) -> Vec<Option<u64>> {
    let first = n.content.first().map_or_default(|r| r.content.as_slice());
    let mut cols: Vec<Option<u64>> = Vec::new();
    for c in first {
        let span = span_of(c.attrs.get("colspan")).min(MAX_COLS - cols.len());
        let widths = c.attrs.get("colwidth").and_then(Value::as_array);
        cols.extend((0..span).map(|i| width_of(widths.and_then(|ws| ws.get(i)))));
    }
    cols
}

/// The editor's `spanOf`: an integer above 1, at most `MAX_SPAN`; anything else 1.
fn span_of(v: Option<&Value>) -> usize {
    let n = v
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && *n > 1.0);
    n.map_or(1, |n| {
        usize::try_from(float_to_u64(n.min(MAX_SPAN))).unwrap_or(1)
    })
}

/// The editor's `widthOf`: a finite number above 0, else no width (0 is a column without one).
fn width_of(v: Option<&Value>) -> Option<u64> {
    let w = v
        .and_then(Value::as_f64)
        .filter(|w| w.is_finite() && *w > 0.0)?;
    Some(float_to_u64(w))
}

/// The editor's `sumOf`: each column at least `MIN_WIDTH`, a column without a width exactly that.
fn sum_of(cols: &[Option<u64>]) -> u64 {
    cols.iter().fold(0u64, |t, c| {
        t.saturating_add(c.unwrap_or(MIN_WIDTH).max(MIN_WIDTH))
    })
}

/// The editor's `fit`: widths summing past `MAX_TABLE_WIDTH` scale down in proportion, each at least `MIN_WIDTH`.
fn fit(cols: Vec<Option<u64>>) -> Vec<Option<u64>> {
    let total = sum_of(&cols);
    if total <= MAX_TABLE_WIDTH {
        return cols;
    }
    let scale = |w: u64| {
        u64::try_from(
            u128::from(w.max(MIN_WIDTH)) * u128::from(MAX_TABLE_WIDTH) / u128::from(total),
        )
        .unwrap_or(u64::MAX)
    };
    cols.into_iter()
        .map(|c| c.map(|w| scale(w).max(MIN_WIDTH)))
        .collect()
}

pub(super) fn row(w: &mut W<'_>, n: &Node) {
    w.raw("<tr>");
    w.children(n);
    w.raw("</tr>");
}

/// `th`/`td` with `colspan`/`rowspan` (when not 1), `data-colwidth` and `data-background`.
pub(super) fn cell(w: &mut W<'_>, n: &Node, tag: &str) {
    w.raw("<");
    w.raw(tag);
    for key in ["colspan", "rowspan"] {
        if let Some(v) = n.attrs.get(key).and_then(Value::as_u64).filter(|v| *v != 1) {
            w.attr(key, &v.to_string());
        }
    }
    w.data_attrs(n, &["colspan", "rowspan"]);
    w.raw(">");
    w.children(n);
    w.raw("</");
    w.raw(tag);
    w.raw(">");
}
