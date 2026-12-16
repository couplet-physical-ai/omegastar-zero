//! The limits every docs write enforces, served by `docs.me_get` so clients check before they send.

use serde::Serialize;
use utoipa::ToSchema;

/// A page tree is at most this many levels deep; every recursive tree query stops here.
pub const MAX_DEPTH: i32 = 100;
/// Largest stored document, in bytes of its JSON.
pub const MAX_CONTENT_BYTES: usize = 4 * 1024 * 1024;
/// Largest comment or message body, in bytes.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;
/// Largest request body a docs JSON route reads.
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Most pages one copy creates.
pub const MAX_COPY: usize = 500;
/// Most nodes one `docs.page_descendants` answer carries.
pub const MAX_DESCENDANTS: usize = 500;
/// Longest page title, in characters.
pub const MAX_TITLE: usize = 500;
/// Most pages one `docs.page_list` tree carries.
pub const MAX_TREE_PAGES: usize = 20_000;

/// What `docs.me_get` reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = DocsLimits)]
pub struct Limits {
    pub max_depth: i32,
    pub max_content_bytes: usize,
    pub max_message_bytes: usize,
    pub max_table_cells: usize,
    pub max_body_bytes: usize,
    pub max_copy_pages: usize,
    pub max_title_chars: usize,
}

/// The limits this build enforces.
pub fn limits() -> Limits {
    Limits {
        max_depth: MAX_DEPTH,
        max_content_bytes: MAX_CONTENT_BYTES,
        max_message_bytes: MAX_MESSAGE_BYTES,
        max_table_cells: omz_docmodel::MAX_TABLE_CELLS,
        max_body_bytes: MAX_BODY_BYTES,
        max_copy_pages: MAX_COPY,
        max_title_chars: MAX_TITLE,
    }
}

#[cfg(test)]
mod tests {
    use super::limits;

    #[test]
    fn me_reports_the_limits_the_writes_enforce() {
        let l = limits();
        assert_eq!(l.max_depth, 100);
        assert_eq!(l.max_content_bytes, 4_194_304);
        assert_eq!(l.max_message_bytes, 65_536);
        assert_eq!(l.max_body_bytes, 8_388_608);
        assert_eq!(l.max_copy_pages, 500);
        assert_eq!(l.max_title_chars, 500);
        assert_eq!(l.max_table_cells, omz_docmodel::MAX_TABLE_CELLS);
    }
}
