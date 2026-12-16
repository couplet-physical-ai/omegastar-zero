//! Page-wide numbers the macros show (equations, figures, citations) and sources other macros point at (Mermaid
//! code by index), collected in one pass over the storage elements, in document order, before the walk.
use super::cx::Cx;
use super::macros::{macro_name, param, plain_body};
use std::collections::HashMap;

#[derive(Debug, Default)]
pub(super) struct Numbers {
    /// Equation anchor → number. Math blocks with an anchor are numbered in page order (LaTeX Math's rule).
    pub equations: HashMap<String, u32>,
    /// Math macro (or ADF node) element → its equation number.
    pub equation_at: HashMap<usize, u32>,
    /// Numbered equations as (number, anchor, LaTeX), for `mathblock-table`.
    pub equation_list: Vec<(u32, String, String)>,
    /// Caption anchor → (label, number), numbered per label (`Figure 1`, `Table 1`).
    pub captions: HashMap<String, (String, u32)>,
    pub caption_at: HashMap<usize, (String, u32)>,
    /// Citation macro element → reference number (first citation of a work numbers it).
    pub cite_at: HashMap<usize, u32>,
    /// The first citing macro of each reference, in number order.
    pub references: Vec<usize>,
    /// The page has a `cite-summary` (its in-text citations link to the list).
    pub bibliography: bool,
    /// Sources of `code` macros in Mermaid, in page order (a Forge Mermaid diagram names one by index).
    pub mermaid: Vec<String>,
}

#[derive(Default)]
struct Scan {
    n: Numbers,
    labels: HashMap<String, u32>,
    works: HashMap<String, u32>,
}

pub(super) fn scan(cx: &Cx<'_>) -> Numbers {
    let mut s = Scan::default();
    for el in 0..cx.dom.els.len() {
        match cx.dom.name(el) {
            "ac:structured-macro" | "ac:macro" => s.storage_macro(cx, el),
            "ac:adf-extension" => s.adf(cx, el),
            _ => {}
        }
    }
    s.n
}

impl Scan {
    fn storage_macro(&mut self, cx: &Cx<'_>, el: usize) {
        match macro_name(cx, el).as_str() {
            "mathblock" => self.equation(el, param(cx, el, "anchor"), super::code::latex(cx, el)),
            "captioneditem" => self.caption(cx, el),
            "doi-cite" | "single-cite-plain" => self.cite(cx, el),
            "cite-summary" => self.n.bibliography = true,
            "code"
                if param(cx, el, "language")
                    .is_some_and(|l| l.trim().eq_ignore_ascii_case("mermaid")) =>
            {
                self.n.mermaid.push(plain_body(cx, el).unwrap_or_default());
            }
            _ => {}
        }
    }

    /// A Forge LaTeX Math block (`…/static/mathblock`) numbers like the classic macro.
    fn adf(&mut self, cx: &Cx<'_>, ext: usize) {
        let Some(node) = cx.dom.child(ext, "ac:adf-node") else {
            return;
        };
        if super::adf::forge_key(cx, node).as_deref() == Some("mathblock") {
            let latex = super::adf::guest_param(cx, node, "latex").unwrap_or_default();
            self.equation(node, super::adf::guest_param(cx, node, "anchor"), latex);
        }
    }

    fn equation(&mut self, el: usize, anchor: Option<String>, latex: String) {
        let Some(anchor) = anchor
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
        else {
            return;
        };
        let n = u32::try_from(self.n.equation_list.len()).map_or(u32::MAX, |n| n.saturating_add(1));
        self.n.equations.entry(anchor.clone()).or_insert(n);
        self.n.equation_at.insert(el, n);
        self.n.equation_list.push((n, anchor, latex));
    }

    fn caption(&mut self, cx: &Cx<'_>, el: usize) {
        let label = param(cx, el, "name")
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty());
        let label = label.unwrap_or_else(|| "Figure".into());
        let n = *self
            .labels
            .entry(label.clone())
            .and_modify(|n| *n += 1)
            .or_insert(1);
        if let Some(a) = param(cx, el, "anchor")
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty())
        {
            self.n.captions.entry(a).or_insert((label.clone(), n));
        }
        self.n.caption_at.insert(el, (label, n));
    }

    fn cite(&mut self, cx: &Cx<'_>, el: usize) {
        let key = param(cx, el, "citeID")
            .or_else(|| param(cx, el, "compiledCite"))
            .unwrap_or_default();
        let key = key.trim().to_string();
        let next = u32::try_from(self.n.references.len()).map_or(u32::MAX, |n| n.saturating_add(1));
        let n = if key.is_empty() {
            next
        } else {
            *self.works.entry(key).or_insert(next)
        };
        if n == next {
            self.n.references.push(el);
        }
        self.n.cite_at.insert(el, n);
    }
}
