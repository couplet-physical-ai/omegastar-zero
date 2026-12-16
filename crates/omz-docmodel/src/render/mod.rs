// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Pages for display from Yjs: `read_full`'s document in HTML, markdown and text, plus markers where an element of
//! a newer schema sits and where the page budget stopped the read (never in a public `Doc`, `validate` or schema).
pub(crate) mod marker;
mod standin;

use crate::html::HtmlOpts;
use crate::markdown::MarkdownOpts;
use crate::model::Doc;
use crate::yjs::{Damage, read_marked};
use yrs::{ReadTxn, XmlFragmentRef};

pub(crate) use standin::{ReadKind, Standins};

/// One render read of a page: write it in any format. `damage` is `read_full`'s report (`cut` when it stopped).
#[derive(Clone, Debug)]
pub struct PageRender {
    doc: Doc,
    pub damage: Damage,
}

impl PageRender {
    /// `to_html` with `div.os-unknown` / `span.os-unknown` placeholders and a `div.os-cut` where the read stopped.
    pub fn html(&self, opts: &HtmlOpts) -> String {
        super::html::to_html(&self.doc, opts)
    }

    /// `to_markdown_with` with `<!-- os-unknown -->` and `<!-- os-cut: … -->` comment markers.
    pub fn markdown(&self, opts: &MarkdownOpts<'_>) -> String {
        super::markdown::to_markdown_with(&self.doc, opts)
    }

    /// `to_text`: nothing for unknown elements, one `[os-cut: …]` line where the read stopped.
    pub fn text(&self) -> String {
        super::text::to_text(&self.doc)
    }

    /// True when the page budget stopped the read (`damage.cut`).
    pub fn was_cut(&self) -> bool {
        self.damage.cut.is_some()
    }
}

/// Reads the page once for display (same limits and damage as `read_full`).
pub fn render_page(txn: &impl ReadTxn, frag: &XmlFragmentRef) -> PageRender {
    let (root, damage) = read_marked(txn, frag, &Standins::fresh());
    PageRender {
        doc: Doc(root),
        damage,
    }
}

/// The page as static HTML with its markers (`render_page(..).html(opts)`).
pub fn render_html(txn: &impl ReadTxn, frag: &XmlFragmentRef, opts: &HtmlOpts) -> String {
    render_page(txn, frag).html(opts)
}

/// The page as markdown with its markers (`render_page(..).markdown(opts)`).
pub fn render_markdown(
    txn: &impl ReadTxn,
    frag: &XmlFragmentRef,
    opts: &MarkdownOpts<'_>,
) -> String {
    render_page(txn, frag).markdown(opts)
}

/// The page as plain text with the cut line (`render_page(..).text()`).
pub fn render_text(txn: &impl ReadTxn, frag: &XmlFragmentRef) -> String {
    render_page(txn, frag).text()
}
