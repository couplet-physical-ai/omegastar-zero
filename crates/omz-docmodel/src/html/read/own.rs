//! Our own vocabulary read back exactly as `to_html` writes it: `DocStatic` views (`os-<type>` classes) and the older
//! `data-type` elements, with node attrs as kebab-case `data-*`.
use super::flow::Flow;
use super::{Ctx, Handler, Reader, atoms, blocks, container, image, lists, table, views};
use crate::html::arena::El;
use crate::html::tags::kebab;
use crate::model::{Mark, Node};
use crate::repair::clean_attrs;
use crate::schema::{AttrSpec, AttrType, schema};
use crate::urls;
use serde_json::{Map, Number, Value};

pub(super) type Attrs = Map<String, Value>;

const HANDLERS: &[(&str, Handler)] = &[
    ("taskList", lists::task_list),
    ("decisionList", lists::decision_list),
    ("taskItem", super::block),
    ("decisionItem", super::block),
    ("panel", panel),
    ("expand", blocks::expand),
    ("columns", columns),
    ("column", super::block),
    ("codeBlock", views::code),
    ("table", table::wrapper),
    ("image", image::figure),
    ("file", atoms::block),
    ("embed", atoms::block),
    ("linkCard", atoms::block),
    ("toc", atoms::block),
    ("childPages", atoms::block),
    ("include", atoms::block),
    ("mathBlock", views::source),
    ("diagram", views::source),
    ("pageLink", atoms::inline),
    ("entityLink", atoms::inline),
    ("mention", atoms::inline),
    ("date", atoms::inline),
    ("status", atoms::inline),
    ("emoji", atoms::inline),
    ("math", atoms::inline),
];

/// Node types the older `data-type` vocabulary names (codeBlock and table never carried one).
const DATA_TYPES: &[&str] = &[
    "taskList",
    "decisionList",
    "taskItem",
    "decisionItem",
    "panel",
    "expand",
    "columns",
    "column",
    "image",
    "file",
    "embed",
    "linkCard",
    "toc",
    "childPages",
    "include",
    "mathBlock",
    "diagram",
    "pageLink",
    "entityLink",
    "mention",
    "date",
    "status",
    "emoji",
    "math",
];

/// Tags that are marks (`<mark>` reads `data-color`).
const MARK_TAGS: &[(&str, &str)] = &[
    ("b", "bold"),
    ("strong", "bold"),
    ("i", "italic"),
    ("em", "italic"),
    ("u", "underline"),
    ("ins", "underline"),
    ("s", "strike"),
    ("del", "strike"),
    ("strike", "strike"),
    ("code", "code"),
    ("kbd", "code"),
    ("samp", "code"),
    ("tt", "code"),
    ("sub", "subscript"),
    ("sup", "superscript"),
    ("mark", "highlight"),
];

/// The node type an element of our vocabulary stands for: its `data-type`, else its `DocStatic` view class.
pub(super) fn kind(el: El<'_>) -> Option<&'static str> {
    match el.attr("data-type") {
        Some(t) => DATA_TYPES.iter().find(|n| **n == t).copied(),
        None => views::kind(el),
    }
}

pub(super) fn handler(el: El<'_>) -> Option<Handler> {
    let k = kind(el)?;
    HANDLERS.iter().find(|(n, _)| *n == k).map(|(_, h)| *h)
}

/// The mark an element applies to its content: `a[href]`, a mark tag or `span[data-type=textColor]`.
pub(super) fn tag_mark(el: El<'_>) -> Option<Mark> {
    if el.attr("data-type") == Some("textColor") {
        return mark(el, "textColor");
    }
    if kind(el).is_some() || is_docs_wrapper(el) {
        return None;
    }
    if el.name == "a" {
        return link(el.attr("href")?);
    }
    let (_, kind) = MARK_TAGS.iter().find(|(t, _)| *t == el.name)?;
    mark(el, kind)
}

/// Google Docs wraps a whole paste in `<b style="font-weight:normal" id="docs-internal-guid-…">`.
fn is_docs_wrapper(el: El<'_>) -> bool {
    el.name == "b"
        && el
            .attr("id")
            .is_some_and(|id| id.starts_with("docs-internal-guid"))
}

fn mark(el: El<'_>, kind: &str) -> Option<Mark> {
    let (_, spec) = schema().mark(kind)?;
    let attrs = clean_attrs(&spec.attrs, read_attrs(el, &spec.attrs));
    Some(Mark {
        kind: kind.to_string(),
        attrs,
    })
}

/// A link mark when `href` (without surrounding ASCII whitespace) passes the schema's URL rule.
pub(super) fn link(href: &str) -> Option<Mark> {
    let href = urls::as_written_pasted(href);
    let (_, spec) = schema().mark("link")?;
    let mut given = Map::new();
    given.insert("href".into(), Value::String(href.to_string()));
    let attrs = clean_attrs(&spec.attrs, given);
    attrs
        .get("href")
        .is_some_and(Value::is_string)
        .then(|| Mark {
            kind: "link".into(),
            attrs,
        })
}

/// Every attr of node `kind` found as `data-<kebab-name>` on `el`.
pub(super) fn data_attrs(el: El<'_>, kind: &str) -> Attrs {
    schema()
        .node(kind)
        .map_or_default(|(_, spec)| read_attrs(el, &spec.attrs))
}

fn read_attrs(el: El<'_>, specs: &[AttrSpec]) -> Attrs {
    let mut out = Map::new();
    for a in specs {
        let raw = el.attr(&format!("data-{}", kebab(&a.name)));
        if let Some(v) = raw.and_then(|raw| parse_value(a.kind, raw)) {
            out.insert(a.name.clone(), v);
        }
    }
    out
}

fn parse_value(kind: AttrType, raw: &str) -> Option<Value> {
    match kind {
        AttrType::Integer | AttrType::Number => serde_json::from_str::<Number>(raw.trim())
            .ok()
            .map(Value::Number),
        AttrType::Boolean => raw.parse::<bool>().ok().map(Value::Bool),
        AttrType::IntegerArray => int_list(raw),
        AttrType::Url => Some(Value::String(urls::as_written_pasted(raw).to_string())),
        AttrType::String | AttrType::Enum | AttrType::Uuid | AttrType::Date => {
            Some(Value::String(raw.to_string()))
        }
    }
}

fn int_list(raw: &str) -> Option<Value> {
    let items: Option<Vec<Value>> = raw
        .split(',')
        .take(1000)
        .map(|s| s.trim().parse::<u64>().ok().map(Value::from))
        .collect();
    items.map(Value::Array)
}

/// Clean attrs for node `kind`, or `None` when a required attr is missing or invalid.
pub(super) fn complete(kind: &str, attrs: Attrs) -> Option<Attrs> {
    let (_, spec) = schema().node(kind)?;
    let attrs = clean_attrs(&spec.attrs, attrs);
    spec.missing_required(&attrs).is_none().then_some(attrs)
}

/// `s` cut to `max` UTF-16 units (the schema's `maxLength` unit).
pub(super) fn fit(s: &str, max: usize) -> String {
    let mut used = 0;
    s.chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= max
        })
        .collect()
}

/// `div.os-panel` (its head is decoration, its body a plain div) or the older `div[data-type=panel]`.
fn panel(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    container(
        r,
        dom.children(el.id),
        ctx,
        flow,
        Node::element("panel", data_attrs(el, "panel"), Vec::new()),
    );
}

/// Two or three `column`s directly in the doc; anything else keeps only the content.
fn columns(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    let cols: Vec<El<'_>> = dom
        .child_els(el.id)
        .filter(|c| c.attr("data-type") == Some("column"))
        .collect();
    if ctx.depth != 2 || !(2..=3).contains(&cols.len()) {
        return super::block(r, el, ctx, flow);
    }
    let inner = ctx.deeper(2);
    let content = cols
        .iter()
        .map(|c| {
            let blocks = r.blocks_of(c.id, &inner);
            r.node("column", data_attrs(*c, "column"), blocks)
        })
        .collect();
    let node = r.node("columns", data_attrs(el, "columns"), content);
    flow.block(node);
}
