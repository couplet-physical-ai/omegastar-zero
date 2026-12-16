//! A sidebar layout and the rules that merge one layout over another.

use std::collections::HashSet;

use omz_core::{Error, Result};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Modules the sidebar pins while nobody has saved a layout: the v0.2 rule.
pub const BUILT_IN_PINNED: [&str; 3] = ["tasks", "chat", "docs"];

/// Most modules one layout may name.
pub const MAX_MODULES: usize = 200;

const MAX_ID_CHARS: usize = 64;

/// Which modules sit at the top of the sidebar and which wait under More, each list in order.
/// A module named in neither list goes under More, after the ones listed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    /// Module ids shown at the top of the sidebar and in the phone's tab bar, such as `["tasks", "chat"]`.
    pub pinned: Vec<String>,
    /// Module ids under More, in order.
    #[serde(default)]
    pub more: Vec<String>,
}

impl Layout {
    /// Tasks, Chat and Docs pinned, everything else under More.
    pub fn built_in() -> Self {
        Self {
            pinned: BUILT_IN_PINNED.map(str::to_owned).to_vec(),
            more: Vec::new(),
        }
    }

    /// Checks the ids: lowercase module ids, each named once, at most [`MAX_MODULES`].
    pub fn validate(&self) -> Result<()> {
        let all: Vec<&String> = self.pinned.iter().chain(&self.more).collect();
        if all.len() > MAX_MODULES {
            return Err(invalid(format!(
                "a layout names at most {MAX_MODULES} modules"
            )));
        }
        let mut seen = HashSet::new();
        for id in all {
            if !is_module_id(id) {
                return Err(invalid(format!(
                    "`{id}` is not a module id; ids are lowercase letters, digits, `-` and `_`"
                )));
            }
            if !seen.insert(id.as_str()) {
                return Err(invalid(format!("`{id}` is listed twice")));
            }
        }
        Ok(())
    }

    /// Whether the layout names module `id`.
    pub fn names(&self, id: &str) -> bool {
        self.pinned
            .iter()
            .chain(&self.more)
            .any(|known| known == id)
    }

    /// This layout, with every module it leaves out placed as in `fallback`, after its own.
    #[must_use]
    pub fn over(&self, fallback: &Self) -> Self {
        let missing = |ids: &[String]| -> Vec<String> {
            ids.iter().filter(|id| !self.names(id)).cloned().collect()
        };
        Self {
            pinned: [self.pinned.clone(), missing(&fallback.pinned)].concat(),
            more: [self.more.clone(), missing(&fallback.more)].concat(),
        }
    }

    /// Keeps only the modules `keep` accepts.
    #[must_use]
    pub fn only(mut self, keep: impl Fn(&str) -> bool) -> Self {
        self.pinned.retain(|id| keep(id));
        self.more.retain(|id| keep(id));
        self
    }
}

fn is_module_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && id.len() <= MAX_ID_CHARS
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn invalid(message: String) -> Error {
    Error::BadRequest {
        code: "invalid_sidebar",
        message,
    }
}

/// Where the layout the caller sees comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// The caller's own layout, over the default.
    Personal,
    /// The default an admin saved.
    Default,
    /// Nobody saved one: Tasks, Chat and Docs pinned.
    BuiltIn,
}

/// The layout that applies to someone with this `personal` layout on a server with this `default`.
pub fn effective(personal: Option<&Layout>, default: Option<&Layout>) -> (Source, Layout) {
    let fallback = default.cloned().unwrap_or_else(Layout::built_in);
    match (personal, default) {
        (Some(own), _) => (Source::Personal, own.over(&fallback)),
        (None, Some(_)) => (Source::Default, fallback),
        (None, None) => (Source::BuiltIn, fallback),
    }
}
