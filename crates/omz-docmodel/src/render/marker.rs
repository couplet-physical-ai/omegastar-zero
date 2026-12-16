//! The markers of a render read and their fixed text in each format (shared by the HTML, markdown and text writers).

/// An element of a node type this schema does not know, among blocks.
pub const UNKNOWN: &str = "#unknown";
/// The same inside a textblock.
pub const UNKNOWN_INLINE: &str = "#unknown-inline";
/// Where the page budget stopped the read.
pub const CUT: &str = "#cut";

/// The placeholder text of an unknown element (the editor's `<DocStatic>`).
pub const UNKNOWN_LABEL: &str = "Content this version cannot show";
/// What the cut marker says in HTML.
pub const CUT_LABEL: &str = "The page continues beyond the server's read limits";
/// Markdown for an unknown element, block or inline.
pub const MD_UNKNOWN: &str = "<!-- os-unknown -->";
/// Markdown for the cut, on its own line.
pub const MD_CUT: &str = "<!-- os-cut: the page continues beyond the server's read limits -->";
/// Plain text for the cut, on its own line (unknown elements write no text).
pub const TEXT_CUT: &str = "[os-cut: the page continues beyond the server's read limits]";

/// A block-level marker kind.
pub fn is_block(kind: &str) -> bool {
    kind == UNKNOWN || kind == CUT
}

/// The inline marker kind.
pub fn is_inline(kind: &str) -> bool {
    kind == UNKNOWN_INLINE
}

/// The markdown line of a block marker.
pub fn md_block(kind: &str) -> Option<&'static str> {
    match kind {
        UNKNOWN => Some(MD_UNKNOWN),
        CUT => Some(MD_CUT),
        _ => None,
    }
}

/// True for markdown that is exactly one marker comment (`from_markdown` skips it).
pub fn is_md_marker(s: &str) -> bool {
    let t = s.trim();
    t == MD_UNKNOWN || t == MD_CUT
}
