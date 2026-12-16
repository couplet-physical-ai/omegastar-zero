// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Confluence storage format (XHTML) → `Doc`. Pure and offline: every page, attachment, user, space and wiki URL
//! becomes a placeholder `SourceRef` that the importer resolves later with `resolve_refs` (contract: imported-refs.md).
mod adf;
mod cite;
mod code;
mod colors;
mod cx;
mod dom;
mod finish;
mod flow;
mod inline;
mod layout;
mod links;
mod lists;
mod macros;
mod math;
mod media;
mod nav;
mod numbers;
mod parse;
mod rendered;
mod resolve;
mod table;
mod tables;
mod textblocks;

use crate::model::Doc;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::BTreeSet;

pub(crate) use resolve::is_placeholder;
pub use resolve::{has_placeholders, resolve_refs};
use serde::de;

/// The page being converted: its space, its Confluence content id and the site (`https://x.atlassian.net`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ConfluenceCtx {
    pub space_key: String,
    pub content_id: String,
    pub site_base: String,
    /// Unmapped macros shown as one short line `[<name> — not migrated]` without parameters (dynamic listing
    /// macros with no content of their own). Their note is still emitted, and a rich body is still kept.
    #[serde(default)]
    pub quiet_macros: BTreeSet<String>,
}

/// A converted page: a valid document with placeholders in place, plus what the importer needs for pass 2.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Imported {
    #[serde(deserialize_with = "de_doc")]
    pub doc: Doc,
    pub notes: Vec<ImportNote>,
    /// Every reference to resolve, in document order; `refs[n]` owns placeholder number `n`.
    pub refs: Vec<SourceRef>,
    pub anchors: Vec<SourceAnchor>,
    pub excerpts: Vec<SourceExcerpt>,
}

/// Something the converter could not map exactly. Never holds page text. `(kind, name)` is the stable key reports
/// count by: `name` is one of `NOTE_CODES` for lossy/invalid notes, the macro name for `unmapped_macro`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportNote {
    pub kind: NoteKind,
    pub name: String,
    pub detail: String,
    /// The top-level block the note is about, when there is one.
    pub block_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteKind {
    UnmappedMacro,
    Lossy,
    BrokenRef,
    Invalid,
}

/// One unresolved reference, located in the doc by its exact placeholder value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceRef {
    pub placeholder: String,
    pub kind: RefKind,
    /// Node or mark type carrying it: pageLink | include | childPages | image | file | mention | link.
    pub node: String,
    /// The schema attr holding the placeholder: pageId | attachmentId (+ blobId) | email | href.
    pub attr: String,
    /// The top-level block containing it (reports only, never for locating).
    pub block_id: Option<String>,
    /// Link body or alt text, for the fallback when the target is missing.
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RefKind {
    /// `whole_page`: a whole-page `include` (`targetBlockId` stays null). Otherwise `excerpt` is the name for
    /// `excerpt-include`/`multiexcerpt-include`, None for the target's default excerpt. `posting_day` as written.
    Page {
        content_id: Option<String>,
        space_key: Option<String>,
        title: Option<String>,
        posting_day: Option<String>,
        anchor: Option<String>,
        excerpt: Option<String>,
        #[serde(default)]
        whole_page: bool,
    },
    Attachment {
        filename: String,
        owner: Option<PageKey>,
        version_at_save: Option<u32>,
    },
    User {
        account_id: Option<String>,
        userkey: Option<String>,
        username: Option<String>,
    },
    Space {
        space_key: String,
    },
    WikiUrl {
        url: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PageKey {
    pub content_id: Option<String>,
    pub space_key: Option<String>,
    pub title: Option<String>,
    pub posting_day: Option<String>,
}

/// A heading (name = its text with whitespace removed, `heading: true`, linked as `#h-<blockId>`) or an
/// `anchor` macro (`heading: false`: the block containing it, linked as `#b-<blockId>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceAnchor {
    pub name: String,
    pub block_id: String,
    pub heading: bool,
}

/// An `excerpt` / `multiexcerpt` body (name None = the unnamed excerpt) and its first block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceExcerpt {
    pub name: Option<String>,
    pub block_id: String,
}

/// What `resolve_refs` does with one placeholder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Resolution {
    /// Merge these attrs into the node (or the link mark); values the schema refuses are skipped.
    Set(Map<String, Value>),
    /// Inline atom → linked text; block → a paragraph holding that link; link mark → new href.
    ReplaceWithLink {
        href: String,
        text: String,
    },
    /// Inline atom → plain text; block → a paragraph; link mark → removed (text kept).
    ReplaceWithText(String),
    /// Block → a paragraph with this text; inline atom → text; link mark → removed.
    ReplaceWithParagraph(String),
    /// Inline atom → `pageLink`; block → a paragraph (same `blockId`) holding it; link mark → removed.
    ReplaceWithPageLink {
        page_id: String,
        target_block_id: Option<String>,
    },
    Keep,
}

/// A `Resolution::Set` (or `ReplaceWithPageLink`) value the schema refuses; nothing is written.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error, Serialize)]
#[error("ref {index} (`{placeholder}`): `{attr}` refused: {reason}")]
pub struct ResolveError {
    /// The ref's index in `Imported.refs`.
    pub index: usize,
    pub placeholder: String,
    pub attr: String,
    pub reason: String,
}

/// Converts one storage-format body. Never fails and never panics: unreadable parts become notes.
pub fn from_confluence_storage(xhtml: &str, ctx: &ConfluenceCtx) -> Imported {
    from_confluence(xhtml, None, ctx)
}

/// `from_confluence_storage` with the page's rendered `export_view` HTML: dynamic macros (`recently-updated`,
/// `blog-posts`, `contributors`, `contentbylabel`, `listlabels`) become a static copy of what that view shows.
pub fn from_confluence(xhtml: &str, view: Option<&str>, ctx: &ConfluenceCtx) -> Imported {
    let mut nul = 0;
    let body = if xhtml.contains('\0') {
        super::repair::strip_nul(xhtml, &mut nul).into()
    } else {
        Cow::from(xhtml)
    };
    let (input, cut) = parse::cap_input(&body);
    let parsed = parse::parse(input);
    let view = view.map(|v| v.replace('\0', ""));
    let rendered = rendered::Rendered::build(&parsed.dom, view.as_deref());
    let mut cx = cx::Cx::new(&parsed.dom, ctx, &rendered);
    if nul > 0 {
        cx.lossy(
            "text.nul",
            &format!("{nul} U+0000 (NUL) characters were removed (they cannot be stored)"),
        );
    }
    if cut {
        cx.invalid(
            "input.size",
            "body larger than the converter limit; the rest was dropped",
        );
    }
    if parsed.overflow {
        cx.invalid(
            "input.elements",
            "too many elements; later tags were read as text",
        );
    }
    let (blocks, spans) = cx.doc_blocks();
    finish::finish(cx, blocks, &spans)
}

fn de_doc<'de, D: Deserializer<'de>>(d: D) -> Result<Doc, D::Error> {
    let v = Value::deserialize(d)?;
    super::validate::validate(v).map_err(de::Error::custom)
}

/// Every `name` a `lossy` or `invalid` note can carry (stable codes; `tests/confluence.rs` enforces the list).
pub const NOTE_CODES: &[&str] = &[
    "atom.marks",
    "attachments",
    "card.unsafe",
    "children.params",
    "code.firstline",
    "color.nearest",
    "column.orphan",
    "column.width",
    "depth",
    "details.hidden",
    "drawio",
    "embed.unsafe",
    "emoji.custom",
    "emoji.unknown",
    "excerpt.hidden",
    "gallery",
    "gliffy",
    "iframe",
    "image.caption",
    "image.http",
    "image.inline",
    "image.unsafe",
    "inc-drawio",
    "input.elements",
    "input.size",
    "jira.count",
    "jira.table",
    "layout.columns",
    "layout.nested",
    "link.relative",
    "link.unsafe",
    "math.long",
    "mermaid-cloud",
    "multimedia.player",
    "native-embed",
    "notes.truncated",
    "output.size",
    "page.width",
    "pagetree",
    "panel.style",
    "profile",
    "project-linker",
    "roadmap",
    "search.box",
    "section.columns",
    "status.text",
    "table.colwidth",
    "text.nul",
    "time",
    "toc.params",
    "widget.card",
];
