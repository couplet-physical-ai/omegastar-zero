#![doc = include_str!("dialect.md")]
mod emoji;
mod read;
mod scan;
mod syntax;
mod write;

use crate::model::Doc;
use crate::repair::repair;
use std::fmt;

/// Resolves a page id to the title the reader sees.
pub type PageTitle<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Options for `to_markdown_with`.
#[derive(Clone, Copy, Default)]
pub struct MarkdownOpts<'a> {
    /// Emit `<!-- b:ID -->` before every block that has a blockId (for agents targeting blocks).
    pub block_ids: bool,
    /// Resolves a page id to the viewer's title for `:page[Title]{id=…}` (titles are never stored).
    pub page_title: Option<PageTitle<'a>>,
}

impl fmt::Debug for MarkdownOpts<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MarkdownOpts")
            .field("block_ids", &self.block_ids)
            .field("page_title", &self.page_title.map(|_| "fn"))
            .finish()
    }
}

/// Parses markdown into a valid document (never fails; unknown syntax stays text).
pub fn from_markdown(md: &str) -> Doc {
    from_markdown_noted(md).0
}

/// `from_markdown` plus what the read refused (`ReadNotes`): a refused URL leaves its text, alt or label.
pub fn from_markdown_noted(md: &str) -> (Doc, super::urls::ReadNotes) {
    let (raw, notes) = parse_raw_noted(md);
    (fit(repair(raw)), notes)
}

/// `parse_raw` plus the read's `ReadNotes`.
pub(crate) fn parse_raw_noted(md: &str) -> (super::model::Node, super::urls::ReadNotes) {
    let (raw, refused_urls) = read::parse_noted(md);
    (raw, super::urls::ReadNotes { refused_urls })
}

pub(crate) use read::fit;
use std::ops;

/// The unrepaired tree (ids as written), for callers that settle ids themselves before `repair`.
pub(crate) fn parse_raw(md: &str) -> super::model::Node {
    read::parse(md)
}

/// `parse_raw` plus each top-level block's byte range in `md`, when the reader can tell.
pub(crate) fn parse_spans(md: &str) -> (super::model::Node, Option<Vec<ops::Range<usize>>>) {
    read::parse_spans(md)
}

/// Each top-level block's markdown, as `to_markdown_with` writes it (joined by blank lines).
pub(crate) fn chunks(doc: &Doc, opts: &MarkdownOpts<'_>) -> Vec<String> {
    write::chunks(doc, opts)
}

/// Markdown without block ids.
pub fn to_markdown(doc: &Doc) -> String {
    to_markdown_with(doc, &MarkdownOpts::default())
}

/// Markdown with options.
pub fn to_markdown_with(doc: &Doc, opts: &MarkdownOpts<'_>) -> String {
    write::render(doc, opts)
}
