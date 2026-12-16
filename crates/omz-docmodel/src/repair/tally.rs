// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! What `repair` changed in place without dropping anything (attr values clamped or reset, U+0000 removed), by
//! block, for the Yjs read's `Damage`.
use serde_json::Value;
use std::collections::BTreeMap;

/// A value put in its stored form (a person id lowercased): reported in `attr_fixes`, never counted as a reset.
pub(super) const LOWERED: &str = "lowered";

/// The changes cleaning made to one node or mark: `(attr, "reset" | "clamped" | "lowered")` in order, and U+0000
/// removed.
#[derive(Debug, Default)]
pub(crate) struct Found {
    pub reset: Vec<(String, &'static str)>,
    pub nul: usize,
}

impl Found {
    /// Notes that `attr` was `how` (clamped or reset) and passes its new value on.
    pub(crate) fn note(&mut self, attr: &str, how: &'static str, v: Value) -> Value {
        self.reset.push((attr.to_string(), how));
        v
    }
}

/// Everything one repair changed in place.
#[derive(Debug, Default)]
pub(crate) struct Fixes {
    /// Attr values not kept as given: clamped into range or reset to the default.
    pub attrs_reset: usize,
    /// U+0000 characters removed from text and string attrs.
    pub nul_removed: usize,
    /// Block id → "attr `<name>` reset" (or clamped): the first change in that block or an inline node inside it.
    pub by_block: BTreeMap<String, String>,
    /// The first input node nested past anything repair reads (`Damage.cut`), when it cut any.
    pub cut: Option<String>,
    /// Ids of the blocks around the node being repaired, innermost last.
    stack: Vec<String>,
}

flag! {
    /// Whether the matching `enter` entered a block.
    pub(crate) enum Entry { Entered, Skipped }
}

impl Fixes {
    /// Enters a node; true when it is a block with an id (then `leave` pops it).
    pub(crate) fn enter(&mut self, id: Option<&str>) -> bool {
        id.map(|id| self.stack.push(id.to_string())).is_some()
    }

    pub(crate) fn leave(&mut self, entered: Entry) {
        if entered == Entry::Entered {
            self.stack.pop();
        }
    }

    /// Text with nowhere to go below `MAX_DEPTH` is a cut (`Damage.cut`), never a silent loss: names its block.
    pub(crate) fn lost_text(&mut self) {
        let at = self
            .stack
            .last()
            .map_or_else(|| "the page".to_string(), |id| format!("block {id}"));
        self.cut
            .get_or_insert_with(|| format!("text nested past the depth limit in {at}"));
    }

    /// Counts U+0000 removed from content that is not kept as itself (an inline atom shown as its text).
    pub(crate) fn nul(&mut self, removed: usize) {
        self.nul_removed += removed;
    }

    /// Counts a kept node's changes under its own id, else under the enclosing block's.
    pub(crate) fn commit(&mut self, own: Option<&str>, found: &Found) {
        self.nul_removed += found.nul;
        self.attrs_reset += found
            .reset
            .iter()
            .filter(|(_, how)| *how != LOWERED)
            .count();
        let Some((attr, how)) = found.reset.first() else {
            return;
        };
        if let Some(id) = own.or(self.stack.last().map(String::as_str)) {
            self.by_block
                .entry(id.to_string())
                .or_insert_with(|| format!("attr `{attr}` {how}"));
        }
    }
}

/// `s` without U+0000, adding how many were removed to `removed`.
pub(crate) fn strip_nul(s: &str, removed: &mut usize) -> String {
    let before = s.len();
    let out = s.replace('\0', "");
    *removed += before - out.len();
    out
}
