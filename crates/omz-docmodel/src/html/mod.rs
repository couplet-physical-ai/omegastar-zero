// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Safe static HTML in and out, in the structure of the editor's `<DocStatic>` (one stylesheet styles both).
//! `from_html` also reads the older `data-type` vocabulary and pastes from Google Docs, Word, Confluence and Slack.
#![doc = include_str!("DIFFERENCES.md")]
mod arena;
mod dom;
mod read;
mod style;
mod tags;
mod write;

use crate::model::{Doc, Node};
use crate::repair::repair;
use crate::urls::ReadNotes;
use serde_json::Map;
use std::fmt;
use std::str::FromStr;
use std::sync::Arc;

/// Maps an id or URL to a string; returning `None` keeps the fallback.
pub(crate) type Resolve = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
/// Maps an entity link `(kind, id)` to a URL.
pub(crate) type ResolveEntity = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;

/// Content width of the page: the root's `os-doc--<width>` class (as the editor's `widthClass`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Width {
    #[default]
    Narrow,
    Wide,
    Full,
}

impl Width {
    pub fn as_str(self) -> &'static str {
        match self {
            Width::Narrow => "narrow",
            Width::Wide => "wide",
            Width::Full => "full",
        }
    }
}

/// `"narrow" | "wide" | "full"`, as the page's stored width.
impl FromStr for Width {
    type Err = String;

    fn from_str(s: &str) -> Result<Width, String> {
        match s {
            "narrow" => Ok(Width::Narrow),
            "wide" => Ok(Width::Wide),
            "full" => Ok(Width::Full),
            other => Err(format!("width must be narrow, wide or full, not {other:?}")),
        }
    }
}

/// Options for `to_html`; the default is a narrow fragment with relative links.
#[derive(Clone, Default)]
pub struct HtmlOpts {
    /// Also emit `id="b-<blockId>"` on every non-heading block (headings always get `id="h-<blockId>"`).
    pub anchors: bool,
    /// A whole `<!doctype html>` page with the neutral print stylesheet (the `pdf-html` export); expands render open.
    pub standalone: bool,
    /// The standalone page's `<title>`.
    pub title: Option<String>,
    /// The root's `os-doc--narrow|wide|full` class (and the standalone sheet's column width).
    pub width: Width,
    /// Absolute origin, e.g. `https://omz.example.com`, for `pageLink` (`{base}/d/{pageId}`) and a link's `/…`
    /// path; never guessed (default: relative), so HTML leaving the app (zip/print export, email) must pass one.
    pub base_url: Option<String>,
    /// Attachment URL template with `{id}` (default `/api/v1/docs/attachments/{id}/content`).
    pub attachment_url: Option<String>,
    /// Page id → title for `pageLink` and `include` (default text "Linked page" / "Excerpt").
    pub page_title: Option<Resolve>,
    /// External https image URL → a Docs URL that serves it; without one (or the same URL back) the image
    /// is the pending box linking the original: a page never loads a third-party image.
    pub image_proxy: Option<Resolve>,
    /// Entity link `(kind, id)` → URL (default: the editor's `#e-<kind>-<id>` fragment).
    pub entity_url: Option<ResolveEntity>,
}

impl fmt::Debug for HtmlOpts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HtmlOpts")
            .field("anchors", &self.anchors)
            .field("standalone", &self.standalone)
            .field("title", &self.title)
            .field("width", &self.width)
            .field("base_url", &self.base_url)
            .field("attachment_url", &self.attachment_url)
            .field("page_title", &self.page_title.is_some())
            .field("image_proxy", &self.image_proxy.is_some())
            .field("entity_url", &self.entity_url.is_some())
            .finish()
    }
}

/// Parses untrusted HTML into a valid document; never fails or panics. Scripts, styles, embedded objects, svg, form
/// controls and comments are dropped, unknown elements unwrapped; the lossy cases are pinned in `tests/html.rs`.
pub fn from_html(html: &str) -> Doc {
    from_html_noted(html).0
}

/// `from_html` plus what the read refused (`ReadNotes`): a refused URL leaves its text, alt or title, never fails.
pub fn from_html_noted(html: &str) -> (Doc, ReadNotes) {
    let (raw, notes) = parse_raw_noted(html);
    (repair(raw), notes)
}

/// The unrepaired tree (ids as written), for callers that settle ids themselves before `repair`.
pub(crate) fn parse_raw(html: &str) -> Node {
    parse_raw_noted(html).0
}

/// `parse_raw` plus the read's `ReadNotes`.
pub(crate) fn parse_raw_noted(html: &str) -> (Node, ReadNotes) {
    let (blocks, refused_urls) = read::read(&dom::parse(html));
    (
        Node::element("doc", Map::new(), blocks),
        ReadNotes { refused_urls },
    )
}

/// Safe static HTML: everything escaped, URLs re-checked by the schema's rule (`url_allowed`); never a script, iframe
/// or event handler. Relative link hrefs stay relative without `base_url` (see `HtmlOpts::base_url`).
pub fn to_html(doc: &Doc, opts: &HtmlOpts) -> String {
    write::render(doc, opts)
}
