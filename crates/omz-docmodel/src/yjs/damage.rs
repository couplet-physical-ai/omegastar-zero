// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What a read could not represent faithfully, by block id, so block ops never silently drop it.
use crate::model::Node;
use crate::repair::{Fixes, clean_attrs, strip_nul};
use crate::schema::schema;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// What the reader had to alter. Ops refuse to rewrite it (`OpError::BlockNotEditable`); `write_y` leaves every
/// element it could not read in place.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Damage {
    /// Blocks left out of the read document (a required attr missing or invalid): id → reason.
    pub unreadable: BTreeMap<String, String>,
    /// Blocks whose inline content lost a node on read (shown as its text, or skipped): id → reason.
    pub lossy: BTreeMap<String, String>,
    /// Elements of a node type this schema does not know (written by a newer editor), in document order.
    pub unknown: Vec<UnknownElement>,
    /// How many elements were not read as themselves: unknown elements, unreadable blocks and inline atoms.
    pub elements: usize,
    /// The first element the page budget left out (its block id, else `<tag>@<path>`) when the read stopped there.
    pub cut: Option<String>,
    /// Handle → id of its nearest readable enclosing block, for every `unreadable` key, `unknown` handle and the
    /// `cut` handle (none when that is the page itself).
    pub holders: BTreeMap<String, String>,
    /// Attr values read out of their rule: clamped into range (numbers) or reset to the default. Not in `elements`
    /// and not `lossy`: writes diff against the read, so a stored value nobody changes stays as stored.
    pub attrs_reset: usize,
    /// Block id → its first attr fix ("attr `<name>` reset", "clamped" or "lowered"; an inline node's or mark's goes to
    /// its block). Report-only: a lowered person id is not in `attrs_reset`, so it leaves `is_empty` true.
    pub attr_fixes: BTreeMap<String, String>,
    /// U+0000 characters removed from text and string attrs (PostgreSQL text and jsonb cannot hold them).
    pub nul_removed: usize,
    /// Block ids of the tables over `MAX_TABLE_CELLS` cells, in document order. Report-only, like `attr_fixes`: not in
    /// `is_empty`, never a holder, never refuses an op or a write; a write may keep or shrink them, never grow them.
    pub oversized_tables: Vec<String>,
}

/// One element of an unknown node type.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UnknownElement {
    pub tag: String,
    /// Its stored `blockId`, when it carries one (blocks of a newer schema do).
    pub block_id: Option<String>,
    /// Yjs child indices from the page fragment down to the element (text runs count as children).
    pub path: Vec<usize>,
    /// The nearest enclosing block that was read, if any.
    pub in_block: Option<String>,
    /// `block_id`, else `<tag>@<path joined by '.'>`: a handle for reports and error hints.
    pub handle: String,
}

impl Damage {
    pub fn is_empty(&self) -> bool {
        let fixed = self.attrs_reset > 0 || self.nul_removed > 0;
        self.elements == 0 && self.lossy.is_empty() && self.cut.is_none() && !fixed
    }

    /// Adds what `repair` changed in place (a block's first attr fix becomes its `attr_fixes` reason) and
    /// its input cut (`cut`, when none is set), and removes U+0000 from every reason, so the report is storable too.
    pub(crate) fn add_fixes(&mut self, f: Fixes) {
        self.attrs_reset += f.attrs_reset;
        self.nul_removed += f.nul_removed;
        if self.cut.is_none() {
            self.cut = f.cut;
        }
        for (id, why) in f.by_block {
            self.attr_fixes.entry(id).or_insert(why);
        }
        let reasons = self.lossy.values_mut().chain(self.unreadable.values_mut());
        for why in reasons.chain(self.attr_fixes.values_mut()) {
            *why = storable(why);
        }
    }

    /// The unknown element stored under `block_id`, if one is.
    pub fn unknown_with_id(&self, block_id: &str) -> Option<&UnknownElement> {
        self.unknown
            .iter()
            .find(|u| u.block_id.as_deref() == Some(block_id))
    }
}

impl UnknownElement {
    /// Tag and id as stored, without U+0000.
    pub fn new(
        tag: &str,
        block_id: Option<String>,
        path: Vec<usize>,
        in_block: Option<String>,
    ) -> Self {
        let (tag, block_id) = (storable(tag), block_id.map(|b| storable(&b)));
        let handle = block_id.clone().unwrap_or_else(|| path_handle(&tag, &path));
        UnknownElement {
            tag,
            block_id,
            path,
            in_block,
            handle,
        }
    }
}

fn storable(s: &str) -> String {
    strip_nul(s, &mut 0)
}

/// `<tag>@<path joined by '.'>`: the handle of an element without a block id.
pub(super) fn path_handle(tag: &str, path: &[usize]) -> String {
    let dotted: Vec<String> = path.iter().map(usize::to_string).collect();
    format!("{tag}@{}", dotted.join("."))
}

/// Why a known element cannot be read as itself, if it cannot: `validate` would refuse it.
pub(super) fn unreadable_reason(kind: &str, attrs: &Map<String, Value>) -> Option<String> {
    let (_, spec) = schema().node(kind)?;
    let cleaned = clean_attrs(&spec.attrs, attrs.clone());
    if kind == "embed" {
        return cleaned
            .get("url")
            .is_none_or(Value::is_null)
            .then(|| "`embed` without a valid `url`".to_string());
    }
    spec.missing_required(&cleaned)
        .map(|a| format!("`{kind}` without a valid {}", a.needed()))
}

/// A block element (not an inline atom) that cannot be read as itself: `write_y` leaves it in place.
pub(super) fn is_unreadable_block(n: &Node) -> bool {
    let inline = schema().node(&n.kind).is_some_and(|(_, s)| s.inline);
    !inline && unreadable_reason(&n.kind, &n.attrs).is_some()
}
