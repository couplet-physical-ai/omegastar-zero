use std::fmt::Display;

use axum::extract::{Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use omz_core::page::{decode_cursor, encode_cursor};
use omz_core::{Actor, AppState, Error, Result};
use omz_notify::{Kind as NoticeKind, Notification, name_of, send};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use utoipa::OpenApi;
use uuid::Uuid;

use crate::markup;
use crate::model::{Hit, HitPage, MentionKind, Notified, NotifyInput, SearchParams};

const DEFAULT_LIMIT: u16 = 20;
const MAX_LIMIT: u16 = 50;
/// Most people one text may notify, so a pasted list cannot page a whole company.
const MAX_RECIPIENTS: usize = 20;
const BODY_CHARS: usize = 280;

#[derive(OpenApi)]
#[openapi(
    paths(search, notify),
    components(schemas(MentionKind, Hit, HitPage, NotifyInput, Notified)),
    tags((name = "mentions", description = "Find people and pages to mention, and tell the people a text mentions"))
)]
pub(crate) struct ApiDoc;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/mentions/search", get(search))
        .route("/api/v1/mentions/notify", post(notify))
        .with_state(state)
}

#[derive(Debug, sqlx::FromRow)]
struct Row {
    id: Uuid,
    label: String,
    detail: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Cursor {
    kind: usize,
    offset: usize,
}

fn kinds(actor: &Actor, asked: Option<&str>) -> Result<Vec<MentionKind>> {
    let Some(asked) = asked else {
        let readable: Vec<_> = MentionKind::ALL
            .into_iter()
            .filter(|kind| kind.readable_by(actor))
            .collect();
        if readable.is_empty() {
            actor.require("people:read")?;
        }
        return Ok(readable);
    };
    let mut kinds = Vec::new();
    for word in asked
        .split(',')
        .map(str::trim)
        .filter(|word| !word.is_empty())
    {
        let kind = MentionKind::ALL
            .into_iter()
            .find(|kind| kind.as_str() == word)
            .ok_or_else(|| Error::BadRequest {
                code: "unknown_kind",
                message: format!("unknown kind `{word}`; kinds are person and doc"),
            })?;
        kind.require(actor)?;
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    Ok(kinds)
}

fn like(text: &str) -> String {
    text.to_lowercase()
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// The roles a docs space can be shared with that the caller holds.
fn group_keys(actor: &Actor) -> Vec<String> {
    match actor {
        Actor::User { roles, .. } => roles.clone(),
        Actor::ApiKey { scopes, .. } => scopes.clone(),
        Actor::Anonymous | Actor::Setup | Actor::LocalRoot => Vec::new(),
    }
}

struct Find<'a> {
    actor: &'a Actor,
    words: Vec<String>,
    prefix: String,
    take: i64,
    offset: i64,
}

async fn find(pool: &PgPool, kind: MentionKind, find: &Find<'_>) -> Result<Vec<Hit>> {
    let rows: Vec<Row> = match kind {
        MentionKind::Person => {
            sqlx::query_as(
                "SELECT id, name AS label, email AS detail FROM omz.people WHERE active \
                 AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w \
                   WHERE NOT (name ILIKE w OR email ILIKE w OR coalesce(title, '') ILIKE w)) \
                 ORDER BY lower(name) LIKE $2 DESC, lower(email) LIKE $2 DESC, lower(name), id \
                 LIMIT $3 OFFSET $4",
            )
            .bind(&find.words)
            .bind(&find.prefix)
            .bind(find.take)
            .bind(find.offset)
            .fetch_all(pool)
            .await?
        }
        MentionKind::Doc => {
            sqlx::query_as(
                "SELECT p.id, p.title AS label, s.name AS detail \
                 FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
                 WHERE p.deleted_at IS NULL \
                 AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w WHERE NOT p.title ILIKE w) \
                 AND (s.visibility = 'everyone' OR s.created_by = $5 OR $7 OR \
                   EXISTS (SELECT 1 FROM omz.docs_space_members m WHERE m.space_id = s.id AND m.person_id = $5) OR \
                   EXISTS (SELECT 1 FROM omz.docs_space_groups g WHERE g.space_id = s.id AND g.group_key = ANY($6))) \
                 ORDER BY lower(p.title) LIKE $2 DESC, p.updated_at DESC, p.id \
                 LIMIT $3 OFFSET $4",
            )
            .bind(&find.words)
            .bind(&find.prefix)
            .bind(find.take)
            .bind(find.offset)
            .bind(find.actor.person())
            .bind(group_keys(find.actor))
            .bind(find.actor.can("docs:admin"))
            .fetch_all(pool)
            .await?
        }
    };
    Ok(rows
        .into_iter()
        .map(|row| {
            let url = match kind {
                MentionKind::Person => format!("/people/{}", row.id),
                MentionKind::Doc => format!("/docs/pages/{}", row.id),
            };
            Hit {
                kind,
                markup: markup::markup(kind.as_str(), &row.id.to_string(), &row.label),
                url,
                id: row.id,
                label: row.label,
                detail: row.detail,
            }
        })
        .collect())
}

fn invalid_cursor(source: &dyn Display) -> Error {
    Error::BadRequest {
        code: "invalid_cursor",
        message: format!("invalid cursor: {source}"),
    }
}

#[utoipa::path(get, path = "/api/v1/mentions/search", operation_id = "mentions.search", tag = "mentions",
    summary = "Find people and pages to mention, best match first, as the caller may see them",
    params(SearchParams), responses((status = 200, description = "A page of people and pages", body = HitPage)))]
pub(crate) async fn search(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<SearchParams>,
) -> Result<Json<HitPage>> {
    let kinds = kinds(&actor, params.kinds.as_deref())?;
    let limit = params.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let at: Cursor = params
        .cursor
        .as_deref()
        .map(decode_cursor)
        .transpose()?
        .unwrap_or_default();
    let words: Vec<&str> = params.q.split_whitespace().collect();
    let mut find_with = Find {
        actor: &actor,
        words: words
            .iter()
            .map(|word| format!("%{}%", like(word)))
            .collect(),
        prefix: format!("{}%", like(&words.join(" "))),
        take: i64::from(limit) + 1,
        offset: 0,
    };
    let db = state.db()?;
    let mut items = Vec::new();
    for (index, kind) in kinds.into_iter().enumerate().skip(at.kind) {
        let offset = if index == at.kind { at.offset } else { 0 };
        find_with.offset = i64::try_from(offset).map_err(|source| invalid_cursor(&source))?;
        let enabled = state
            .module(kind.module())
            .is_some_and(|m| m.state().is_enabled());
        let mut hits = if enabled {
            find(db.pool(), kind, &find_with).await?
        } else {
            Vec::new()
        };
        let room = usize::from(limit) - items.len();
        if hits.len() > room {
            hits.truncate(room);
            items.extend(hits);
            let next = encode_cursor(&Cursor {
                kind: index,
                offset: offset + room,
            })?;
            return Ok(Json(HitPage {
                items,
                next_cursor: Some(next),
            }));
        }
        items.extend(hits);
    }
    Ok(Json(HitPage {
        items,
        next_cursor: None,
    }))
}

fn invalid(code: &'static str, message: &str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}

#[utoipa::path(post, path = "/api/v1/mentions/notify", operation_id = "mentions.notify", tag = "mentions",
    summary = "Tell the people a text mentions, as the caller, with a link to where the text is",
    request_body = NotifyInput, responses((status = 200, description = "Who was told and who was not", body = Notified)))]
pub(crate) async fn notify(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<NotifyInput>,
) -> Result<Json<Notified>> {
    actor.require("people:read")?;
    let by = actor.person().ok_or(Error::Unauthorized)?;
    if !input.url.starts_with('/') {
        return Err(invalid(
            "invalid_url",
            "url must be an app path starting with /",
        ));
    }
    let mentioned = markup::people(&input.text);
    if mentioned.len() > MAX_RECIPIENTS {
        return Err(invalid(
            "too_many_mentions",
            "a text may notify at most 20 people",
        ));
    }
    let others: Vec<Uuid> = mentioned.iter().copied().filter(|id| *id != by).collect();
    let reachable = crate::active_people(state.db()?.pool(), &others).await?;
    let who = name_of(&state, by).await;
    let title = match input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        Some(context) => format!("{who} mentioned you in {context}"),
        None => format!("{who} mentioned you"),
    };
    let body: String = markup::plain(&input.text)
        .chars()
        .take(BODY_CHARS)
        .collect();
    let notification = Notification {
        actor: Some(by),
        data: json!({"sender": by, "mention": true}),
        ..Notification::new(NoticeKind::Module, title, body, input.url)
    };
    let mut notified = Vec::new();
    for person in reachable {
        if send(&state, person, notification.clone()).await.is_some() {
            notified.push(person);
        }
    }
    let skipped = mentioned
        .into_iter()
        .filter(|id| !notified.contains(id))
        .collect();
    Ok(Json(Notified { notified, skipped }))
}
