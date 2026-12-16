//! Reactions: one emoji per person per target (a page or a comment), at comment level on the target's page.
//! Each change is one transaction with its audit row (ids only, never the emoji); a repeat changes nothing.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Query, State};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, json};
use sqlx::PgConnection;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, acl};
use crate::events;
use crate::m3::comments::{comment_not_found, locate};

const MAX_EMOJI_CHARS: usize = 64;

/// One emoji on a target: how many people chose it and whether you did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsReaction)]
pub struct Reaction {
    pub emoji: String,
    pub count: i64,
    pub mine: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = DocsReactionTarget)]
pub enum TargetKind {
    Page,
    Comment,
}

impl TargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Comment => "comment",
        }
    }
}

#[derive(Debug, Deserialize, ToSchema, IntoParams)]
#[into_params(parameter_in = Query)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsReactionIn)]
pub struct ReactionIn {
    pub target_kind: TargetKind,
    pub target_id: Uuid,
    /// 1-64 characters, no whitespace or control characters.
    pub emoji: String,
}

/// A target's reactions after the change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsReactions)]
pub struct Reactions {
    pub target_kind: TargetKind,
    pub target_id: Uuid,
    pub reactions: Vec<Reaction>,
}

#[utoipa::path(put, path = "/api/v1/docs/reactions", operation_id = "docs.reaction_add", tag = "docs",
    summary = "React to a page or comment with an emoji",
    description = "Add your emoji reaction to a page or a comment (target_kind page or comment, target_id, emoji of \
1-64 characters without spaces). Needs comment access to the page. Adding one you already have changes nothing. \
Returns every reaction on the target with counts and whether each is yours. A hidden or deleted target is 404.",
    request_body = ReactionIn,
    responses((status = 200, body = Reactions), (status = 400, description = "Bad emoji"),
              (status = 403, description = "Needs comment access"), (status = 404, description = "No such target")))]
pub async fn reaction_add(
    State(state): State<AppState>,
    caller: Caller,
    Json(input): Json<ReactionIn>,
) -> Result<Json<Reactions>> {
    caller.write()?;
    change(&state, &caller, &input, Change::Add).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/reactions", operation_id = "docs.reaction_remove", tag = "docs",
    summary = "Take back your emoji reaction",
    description = "Remove your emoji reaction from a page or a comment, named by the query (target_kind, \
target_id, emoji). Needs comment access to the page. Removing one you do not have changes nothing. Returns the \
target's remaining reactions.",
    responses((status = 200, body = Reactions), (status = 404, description = "No such target")))]
pub async fn reaction_remove(
    State(state): State<AppState>,
    caller: Caller,
    Query(input): Query<ReactionIn>,
) -> Result<Json<Reactions>> {
    caller.write()?;
    change(&state, &caller, &input, Change::Remove)
        .await
        .map(Json)
}

/// The emoji rule: 1-64 characters, none of them whitespace or control characters.
pub fn check_emoji(emoji: &str) -> Result<()> {
    let count = emoji.chars().count();
    if (1..=MAX_EMOJI_CHARS).contains(&count)
        && !emoji
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Ok(());
    }
    Err(Error::BadRequest {
        code: "bad_request",
        message: format!("emoji must be 1-{MAX_EMOJI_CHARS} characters without spaces"),
    })
}

/// Adding or removing a reaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Add,
    Remove,
}

impl Change {
    fn action(self) -> &'static str {
        match self {
            Self::Add => "doc_reaction.added",
            Self::Remove => "doc_reaction.removed",
        }
    }
}

/// The page a reaction's target sits on, needing comment access to it.
async fn target_page(state: &AppState, caller: &Caller, input: &ReactionIn) -> Result<Uuid> {
    match input.target_kind {
        TargetKind::Page => {
            acl::page(state, caller, input.target_id)
                .await?
                .require(Level::Comment)?;
            Ok(input.target_id)
        }
        TargetKind::Comment => {
            let at = locate(state, caller, input.target_id).await?;
            at.access.require(Level::Comment)?;
            Ok(at.page_id)
        }
    }
}

/// Adds or removes the caller's reaction; returns the target's reactions.
pub async fn change(
    state: &AppState,
    caller: &Caller,
    input: &ReactionIn,
    how: Change,
) -> Result<Reactions> {
    check_emoji(&input.emoji)?;
    let page = target_page(state, caller, input).await?;
    let mut tx = db::begin(state).await?;
    acl::page_in(&mut tx, caller, page)
        .await?
        .require(Level::Comment)?;
    if input.target_kind == TargetKind::Comment {
        let live: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM omz.docs_comments WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
        )
        .bind(input.target_id)
        .fetch_optional(&mut *tx)
        .await?;
        live.ok_or_else(comment_not_found)?;
    }
    let changed = if how == Change::Add {
        sqlx::query(
            "INSERT INTO omz.docs_reactions (target_kind, target_id, page_id, person_id, emoji) \
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        )
        .bind(input.target_kind.as_str())
        .bind(input.target_id)
        .bind(page)
        .bind(caller.person_id())
        .bind(&input.emoji)
        .execute(&mut *tx)
        .await?
    } else {
        sqlx::query(
            "DELETE FROM omz.docs_reactions \
             WHERE target_kind = $1 AND target_id = $2 AND person_id = $3 AND emoji = $4",
        )
        .bind(input.target_kind.as_str())
        .bind(input.target_id)
        .bind(caller.person_id())
        .bind(&input.emoji)
        .execute(&mut *tx)
        .await?
    };
    if changed.rows_affected() > 0 {
        let action = how.action();
        let mut data = Map::new();
        data.insert("page_id".to_owned(), json!(page));
        let target = format!("{}:{}", input.target_kind.as_str(), input.target_id);
        db::audit(&mut tx, caller, action, &target, data).await?;
    }
    let mut all = summaries(&mut tx, caller, input.target_kind, &[input.target_id]).await?;
    tx.commit().await?;
    if changed.rows_affected() > 0 {
        publish(state, page, input).await;
    }
    Ok(Reactions {
        target_kind: input.target_kind,
        target_id: input.target_id,
        reactions: all.remove(&input.target_id).unwrap_or_default(),
    })
}

async fn publish(state: &AppState, page: Uuid, input: &ReactionIn) {
    if input.target_kind == TargetKind::Page {
        if let Some(space) = events::space_of(state, page).await {
            events::publish_page(state, page, space, "reaction");
        }
        return;
    }
    let thread: Option<Uuid> = match state.db() {
        Ok(db) => sqlx::query_scalar("SELECT thread_id FROM omz.docs_comments WHERE id = $1")
            .bind(input.target_id)
            .fetch_optional(db.pool())
            .await
            .unwrap_or_default(),
        Err(_) => None,
    };
    if let Some(thread) = thread {
        events::publish_comment(state, page, input.target_id, thread, "reaction");
    }
}

/// Each comment's reactions, in the order first chosen.
pub async fn for_comments(
    conn: &mut PgConnection,
    caller: &Caller,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<Reaction>>> {
    summaries(conn, caller, TargetKind::Comment, ids).await
}

async fn summaries(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: TargetKind,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<Reaction>>> {
    let rows: Vec<(Uuid, String, i64, bool)> = sqlx::query_as(
        "SELECT target_id, emoji, count(*), bool_or(person_id = $3) FROM omz.docs_reactions \
         WHERE target_kind = $1 AND target_id = ANY($2) \
         GROUP BY target_id, emoji ORDER BY target_id, min(created_at), emoji",
    )
    .bind(kind.as_str())
    .bind(ids)
    .bind(caller.person_id())
    .fetch_all(conn)
    .await?;
    let mut out: HashMap<Uuid, Vec<Reaction>> = HashMap::new();
    for (target, emoji, count, mine) in rows {
        out.entry(target)
            .or_default()
            .push(Reaction { emoji, count, mine });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{TargetKind, check_emoji};

    #[test]
    fn emoji_are_short_and_have_no_spaces() {
        for good in ["👍", "a", &"x".repeat(64), "🎉🎉"] {
            assert!(check_emoji(good).is_ok(), "{good}");
        }
        for bad in ["", " ", "a b", "x\u{7}", &"x".repeat(65), "\n"] {
            assert!(check_emoji(bad).is_err(), "{bad:?}");
        }
        assert_eq!(TargetKind::Page.as_str(), "page");
        assert_eq!(TargetKind::Comment.as_str(), "comment");
    }
}
