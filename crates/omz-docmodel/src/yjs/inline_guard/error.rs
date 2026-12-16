// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The refusal of `check_unread_inline`: which edited blocks lost which placeholders, with a code and a hint.
use crate::render::marker::MD_UNKNOWN;
use serde::Serialize;
use std::collections::HashSet;
use std::error;
use std::fmt;

/// A whole-page write that removed the placeholder of inline content the server cannot read from an edited block.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UnreadInline {
    pub blocks: Vec<UnreadBlock>,
}

/// One refused block: its id (as the agent sees it), the placeholders the write removed, and `ambiguous` when the
/// write edits text right next to an element that reads as nothing and the body does not say where it stays.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UnreadBlock {
    pub block_id: String,
    pub placeholders: Vec<String>,
    pub ambiguous: bool,
}

impl UnreadInline {
    /// The error code REST and MCP report (the same as block ops use for unread content).
    pub fn code(&self) -> &'static str {
        "unread_content"
    }

    pub fn block_ids(&self) -> Vec<&str> {
        self.blocks.iter().map(|b| b.block_id.as_str()).collect()
    }

    /// A one-line way out, for REST/MCP error hints.
    pub fn hint(&self) -> String {
        let shown: Vec<String> = self
            .blocks
            .iter()
            .flat_map(|b| &b.placeholders)
            .map(|p| format!("`{p}`"))
            .collect();
        let ids = self.block_ids().join(", ");
        let mut out = Vec::new();
        if !shown.is_empty() {
            out.push(format!(
                "keep the placeholder ({}) where the content should stay",
                dedup(shown).join(" / ")
            ));
        }
        if self.blocks.iter().any(|b| b.ambiguous) {
            out.push(format!(
                "send markdown or HTML with `{MD_UNKNOWN}` where the content should stay"
            ));
        }
        format!(
            "{}, or use block ops on {ids} (`replace_text`, or `delete` of the whole block)",
            out.join("; ")
        )
    }
}

impl fmt::Display for UnreadInline {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let each: Vec<String> = self
            .blocks
            .iter()
            .map(|b| format!("block `{}` ({})", b.block_id, what(b)))
            .collect();
        write!(
            f,
            "the write would lose track of content this version cannot show: {}",
            each.join("; ")
        )
    }
}

impl error::Error for UnreadInline {}

fn what(b: &UnreadBlock) -> String {
    let removed =
        (!b.placeholders.is_empty()).then(|| format!("removed: {}", b.placeholders.join(", ")));
    let next = b
        .ambiguous
        .then(|| "edited right next to content this version cannot show".to_string());
    removed
        .into_iter()
        .chain(next)
        .collect::<Vec<_>>()
        .join("; ")
}

pub(super) fn dedup(v: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    v.into_iter().filter(|x| seen.insert(x.clone())).collect()
}
