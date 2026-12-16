use omz_core::{Actor, Result};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::markup::PERSON;

/// What a mention of the mentions module's own points at; other kinds come from [`crate::hooks`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MentionKind {
    Person,
    Doc,
}

impl MentionKind {
    pub(crate) const ALL: [Self; 2] = [Self::Person, Self::Doc];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Person => PERSON,
            Self::Doc => "doc",
        }
    }

    pub(crate) fn module(self) -> &'static str {
        match self {
            Self::Person => "people",
            Self::Doc => "docs",
        }
    }

    pub(crate) fn readable_by(self, actor: &Actor) -> bool {
        match self {
            Self::Person => actor.can("people:read"),
            Self::Doc => ["docs:read", "docs:write", "docs:admin"]
                .iter()
                .any(|permission| actor.can(permission)),
        }
    }

    pub(crate) fn require(self, actor: &Actor) -> Result<()> {
        if self.readable_by(actor) {
            Ok(())
        } else {
            actor.require(&format!("{}:read", self.module()))
        }
    }
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct SearchParams {
    /// Words to find in people's names, emails and titles and in page titles; empty lists all.
    #[serde(default)]
    pub(crate) q: String,
    /// Comma-separated kinds in result order: `person`, `doc` and the kinds modules add, such as `task`.
    /// Default: every kind you may read.
    pub(crate) kinds: Option<String>,
    /// Results per page, 1 to 50; default 20.
    pub(crate) limit: Option<u16>,
    /// Opaque `next_cursor` of the previous page, asked with the same `q` and `kinds`.
    pub(crate) cursor: Option<String>,
}

/// One person, page or other thing to mention.
#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Hit {
    /// `person`, `doc`, or a kind a module adds, such as `task`.
    pub(crate) kind: String,
    /// A person's or page's UUID, or the id the module gives, such as a task's.
    pub(crate) id: String,
    /// The name shown after `@`.
    pub(crate) label: String,
    /// A person's email, the space a page is in, or a task's ref.
    pub(crate) detail: String,
    /// App path that opens it.
    pub(crate) url: String,
    /// What to store for this mention, `@[label](kind:id)`.
    pub(crate) markup: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct HitPage {
    pub(crate) items: Vec<Hit>,
    pub(crate) next_cursor: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct NotifyInput {
    /// Text with mentions in it, `@[Name](person:<id>)`; each person it mentions is told once.
    pub(crate) text: String,
    /// App path where the text is, which the notification opens, such as `/docs/pages/<id>`.
    pub(crate) url: String,
    /// What the text is in, such as a page or task title: "Ada mentioned you in <title>".
    #[serde(default)]
    pub(crate) title: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(crate) struct Notified {
    /// The people told, in the order the text mentions them.
    pub(crate) notified: Vec<Uuid>,
    /// People mentioned but not told: you, people not in the directory or inactive, or while notifications are off.
    pub(crate) skipped: Vec<Uuid>,
}
