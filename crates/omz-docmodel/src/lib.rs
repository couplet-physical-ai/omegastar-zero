// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Docs document model: the Tiptap schema mirror, validation, the Yjs (y-prosemirror) mapping,
//! markdown/HTML/Confluence conversion, block ops and diffs, and the page access, space key, link preview
//! and image sniffing rules. Pure: no IO, no async, no database.
/// A two-variant enum named for what a flag means at the call site, instead of a `bool` parameter, and the
/// `From<bool>` that maps `true` to the first variant.
macro_rules! flag {
    ($(#[$m:meta])* $vis:vis enum $name:ident { $yes:ident, $no:ident }) => {
        $(#[$m])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        $vis enum $name {
            $yes,
            $no,
        }

        impl From<bool> for $name {
            fn from(b: bool) -> Self {
                if b { Self::$yes } else { Self::$no }
            }
        }
    };
}

pub mod access;
mod attrs;
mod confluence;
mod content;
mod diff;
mod html;
mod ids;
pub mod keys;
mod markdown;
mod mentions;
mod merge;
mod model;
pub mod netpolicy;
mod norm;
mod ops;
mod rebase;
mod render;
mod repair;
mod schema;
pub mod sniff;
mod text;
mod urls;
mod validate;
mod yjs;

pub use attrs::{Relative, url_allowed};
pub use confluence::{
    ConfluenceCtx, ImportNote, Imported, NOTE_CODES, NoteKind, PageKey, RefKind, Resolution,
    ResolveError, SourceAnchor, SourceExcerpt, SourceRef, from_confluence, from_confluence_storage,
    has_placeholders, resolve_refs,
};
pub use diff::{BlockChange, ChangeKind, diff};
pub use html::{HtmlOpts, Width, from_html, from_html_noted, to_html};
pub use ids::{new_block_id, seed_new_block_ids, slug};
pub use markdown::{
    MarkdownOpts, PageTitle, from_markdown, from_markdown_noted, to_markdown, to_markdown_with,
};
pub use mentions::{
    PERSON_ID_PATTERN, People, PersonId, mention_addresses, mention_person_id, mentions,
    name_mentions, normalize_mentions,
};
pub use merge::{from_html_onto, from_markdown_onto, keep_unchanged};
pub use model::{Doc, Heading, Mark, Node, Refs, SchemaError, SchemaErrorCode};
pub use ops::{Applied, BlockOp, OpError, apply_ops, apply_to_doc};
pub use rebase::{BlockConflict, ConflictKind, RebaseConflict, rebase_onto, rebase_read};
pub use render::{PageRender, render_html, render_markdown, render_page, render_text};
pub use repair::{repair, repair_full};
pub use schema::{AttrSpec, AttrType, NodeSpec, SCHEMA_JSON, Schema, schema_error, schema_version};
pub use text::{check_storable, check_tables, outline, refs, to_text};
pub use urls::ReadNotes;
pub use validate::{MAX_DEPTH, MAX_NODES, MAX_TABLE_CELLS, MAX_TEXT, validate, validate_blocks};
pub use yjs::{
    AttrReplaced, Damage, FRAGMENT, Kept, KeptWhy, MAX_YJS_DELETE_DEPTH, PageRead, UnknownElement,
    UnreadBlock, UnreadInline, WriteSource, Written, check_unread_inline, ensure_block_ids,
    read_full, read_with_aliases, read_y, write_y, write_y_checked, write_y_checked_by_reading,
};

/// The parsed schema this crate validates against.
pub fn doc_schema() -> &'static Schema {
    schema::schema()
}
