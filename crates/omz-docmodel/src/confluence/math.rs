// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! LaTeX Math beyond single formulas: numbered blocks (`\tag{n}`) and their references, the equation table and
//! units; also the shared builders for math atoms and blocks (classic macros and their Forge versions).
use super::cx::{Cx, Fl, Item, Target, atom, node, para, text};
use super::links::{link_mark, same_page};
use super::macros::param;
use crate::model::{Mark, Node};
use serde_json::json;

/// Anchor names of numbered equations (kept apart from headings and `anchor` macros).
const EQUATION: &str = "mathblock:";
/// Environments that number themselves (their starred forms do not).
const NUMBERED_ENVS: &[&str] = &[
    "equation", "align", "gather", "multline", "eqnarray", "flalign", "alignat",
];

/// An inline formula; over the schema's 4000 units it stays as code text (`math.long`).
pub(super) fn inline(cx: &mut Cx<'_>, src: &str, fl: &Fl) -> Item {
    if src.encode_utf16().count() > 4000 {
        cx.lossy(
            "math.long",
            "a very long inline formula was kept as code text",
        );
        return text(src, &fl.with_mark(Mark::new("code")));
    }
    Item::Inline(atom("math", &[("latex", json!(src))], fl))
}

/// A display formula. A numbered one (`Numbers::equation_at`) shows `\tag{n}` and is what `mathblock-ref` links to.
pub(super) fn block(cx: &mut Cx<'_>, el: usize, src: &str, anchor: Option<String>) -> Vec<Item> {
    let n = cx.numbers.equation_at.get(&el).copied();
    let src = match n {
        Some(n) => tagged(src, n),
        None => src.trim_end_matches(['\n', '\r']).to_string(),
    };
    let mut b = block_node("mathBlock", &[], &src);
    if let (Some(_), Some(a)) = (
        n,
        anchor
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty()),
    ) {
        let id = cx.ensure_id(&mut b);
        cx.bind(Target::Anchor(format!("{EQUATION}{a}")), &id);
    }
    vec![Item::Block(b)]
}

/// A text block (`mathBlock`, `diagram`) holding `src` as its only text.
pub(super) fn block_node(kind: &str, attrs: &[(&str, serde_json::Value)], src: &str) -> Node {
    let src = src.trim_end_matches(['\n', '\r']);
    let content = if src.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(src, Vec::new())]
    };
    node(kind, attrs, content)
}

/// `src` with the equation number shown the `KaTeX` way, unless it already numbers itself.
fn tagged(src: &str, n: u32) -> String {
    let src = src.trim_end();
    let numbered = src.contains("\\tag")
        || NUMBERED_ENVS
            .iter()
            .any(|e| src.contains(&format!("\\begin{{{e}}}")));
    if numbered || src.is_empty() {
        src.to_string()
    } else {
        format!("{src}\n\\tag{{{n}}}")
    }
}

/// A link to a same-page anchor shown as `shown` (resolved like an `ac:link ac:anchor`).
pub(super) fn anchor_link(cx: &mut Cx<'_>, fl: &Fl, anchor: &str, shown: &str) -> Item {
    let ph = cx.add_ref(
        same_page(cx, anchor),
        "link",
        "href",
        Some(shown.to_string()),
    );
    text(shown, &fl.with_mark(link_mark(&ph)))
}

/// `mathblock-ref`: `(n)` linking to the numbered equation; an anchor no block carries shows `(??)` as LaTeX does.
pub(super) fn block_ref(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let anchor = param(cx, el, "anchor")
        .unwrap_or_default()
        .trim()
        .to_string();
    match cx.numbers.equations.get(&anchor).copied() {
        Some(n) => vec![anchor_link(
            cx,
            fl,
            &format!("{EQUATION}{anchor}"),
            &format!("({n})"),
        )],
        None => vec![text("(??)", fl)],
    }
}

/// `mathblock-table`: the page's numbered equations, one row each (number linking to it, formula); nothing when
/// the page numbers none (Confluence shows nothing either).
pub(super) fn table(cx: &mut Cx<'_>, _el: usize, _fl: &Fl) -> Vec<Item> {
    let list = cx.numbers.equation_list.clone();
    let inner = Fl::default();
    let mut rows = Vec::new();
    for (n, anchor, latex) in list {
        let link = anchor_link(
            cx,
            &inner,
            &format!("{EQUATION}{anchor}"),
            &format!("({n})"),
        );
        let formula = inline(cx, latex.trim(), &inner);
        rows.push(node("tableRow", &[], vec![cell(link), cell(formula)]));
    }
    if rows.is_empty() {
        return Vec::new();
    }
    vec![Item::Block(node(
        "table",
        &[("numbered", json!(false)), ("layout", json!("default"))],
        rows,
    ))]
}

fn cell(it: Item) -> Node {
    let content = match it {
        Item::Inline(n) => vec![n],
        Item::Block(_) | Item::Target(_) => Vec::new(),
    };
    node("tableCell", &[], vec![para(content)])
}

/// `unit` (LaTeX Math): an upright inline formula of the unit as written (`°C`, `W/m^2`).
pub(super) fn unit(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let body = param(cx, el, "body").unwrap_or_default();
    if body.trim().is_empty() {
        return Vec::new();
    }
    vec![inline(cx, &unit_latex(body.trim()), fl)]
}

/// A unit as LaTeX: `\mathrm{…}` with `°` as a degree sign and LaTeX's special characters escaped.
fn unit_latex(body: &str) -> String {
    let mut out = String::from("\\mathrm{");
    for c in body.chars() {
        match c {
            '°' => out.push_str("{}^{\\circ}"),
            'µ' | 'μ' => out.push_str("\\mu "),
            '%' | '$' | '#' | '&' if !body.contains('\\') => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out.push('}');
    out
}

/// A Forge unit's LaTeX as `KaTeX` reads it: a bare `$` (a currency unit) escaped.
pub(super) fn forge_unit(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut prev = ' ';
    for c in src.chars() {
        if c == '$' && prev != '\\' {
            out.push('\\');
        }
        out.push(c);
        prev = c;
    }
    out
}
