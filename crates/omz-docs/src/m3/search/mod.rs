//! Full search and quick find. Full search ranks words, simple and english.
//! Only when no visible page matches them does it try title trigrams for typos (`pg_trgm`),
//! or a plain title match where `pg_trgm` is missing.
//! Access is part of every statement: a hidden page never matches.
//! Ranked on `(score DESC, id DESC)`; scores are rounded in SQL so the keyset cursor is exact.

use std::collections::HashMap;

use axum::extract::{RawQuery, State};
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use embed::Meaning;

pub mod embed;
#[cfg(test)]
mod embed_pg_tests;
#[cfg(test)]
pub(crate) mod fixture;
mod highlight;
mod params;
#[cfg(test)]
mod pg_tests;
mod quick;
mod sql;

pub use params::{QuickQuery, SearchQuery};
pub use quick::{Quick, QuickHit};
pub use sql::{CANDIDATE_CAP, STATEMENT_TIMEOUT, TYPO_CAP, Trigrams, busy, search_busy};

/// Longest query, in characters.
pub const MAX_QUERY_CHARS: usize = 500;

/// Where the words must match: anywhere (default), the title only, or the body only.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum In {
    #[default]
    All,
    Title,
    Body,
}

impl In {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Title => "title",
            Self::Body => "body",
        }
    }
}

/// A page in search results.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SearchPage {
    pub id: Uuid,
    pub title: String,
    pub icon: Option<String>,
    pub space_key: String,
    pub space_name: String,
    pub parent_id: Option<Uuid>,
    pub status: String,
    pub edited_at: DateTime<Utc>,
}

/// Plain body text around the matches; `highlights` are `[start, end)` character offsets into `text`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Snippet {
    pub text: String,
    #[schema(value_type = Vec<Vec<u32>>)]
    pub highlights: Vec<[u32; 2]>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SearchHit {
    pub page: SearchPage,
    /// Who created the page; null when unknown
    #[schema(value_type = Option<Object>)]
    pub author: Option<Value>,
    pub score: f64,
    /// `[start, end)` character offsets into `page.title`
    #[schema(value_type = Vec<Vec<u32>>)]
    pub title_highlights: Vec<[u32; 2]>,
    /// Null when the body has no match
    pub snippet: Option<Snippet>,
    /// title or body
    pub matched: String,
}

/// One page of results; `partial`: more pages matched than one search ranks, so only some were ranked.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct SearchResults {
    pub items: Vec<SearchHit>,
    pub next_cursor: Option<String>,
    pub partial: bool,
    /// How typos were matched: `trigram` (`pg_trgm`) or `ilike` (a plain title match, without `pg_trgm`)
    pub fuzzy: String,
    /// True when matches were also ranked by similar meaning (pgvector and an embeddings endpoint)
    pub semantic: bool,
}

#[derive(OpenApi)]
#[openapi(
    paths(search_get, quick::quick_get),
    components(schemas(SearchResults, SearchHit, SearchPage, Snippet, In, Quick, QuickHit))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/search", get(search_get))
        .route("/api/v1/docs/search/quick", get(quick::quick_get))
        .route("/api/v1/docs/quick", get(quick::quick_alias))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/search", operation_id = "docs.search", tag = "docs",
    summary = "Search the pages you can view by words, with typo matching on titles",
    description = "Full-text search over every page you can view (title weighted above body, simple and english \
stemming). q uses websearch syntax: \"exact phrase\", -not, or. When no visible page matches the words, a plain \
query of 3+ characters falls back to title typo matching (pg_trgm trigrams; a plain title match when the database \
has no pg_trgm; the response's fuzzy says which). Filters: space (key, repeat), label (repeat: any of them), author \
(person id or email), updated_after, in=all|title|body. When the database has pgvector and the docs.embeddings \
setting names an embeddings endpoint, in=all matches are also ranked by similar meaning (semantic=false turns it off; \
the response's semantic says whether it ran). Returns items (page summary with space_key and space_name, \
author, score, title_highlights and snippet.highlights as [start, end) character ranges, matched title|body), \
next_cursor and partial (more than 5000 word matches or 500 typo matches: only those were ranked). Hidden pages never \
match and never count. Writes nothing. Errors: 400 for a blank or over-long q or a bad cursor; 503 docs_search_busy \
when a statement passes its 2 s budget (retry, or narrow with space or label). For a page picker use docs.quick_find.",
    params(SearchQuery),
    responses((status = 200, body = SearchResults)))]
async fn search_get(
    State(state): State<AppState>,
    caller: Caller,
    RawQuery(raw): RawQuery,
) -> Result<Json<SearchResults>> {
    caller.read()?;
    let query = params::parse(raw.as_deref())?;
    search(&state, &caller, &query).await.map(Json)
}

/// The search behind `GET /api/v1/docs/search`, for a resolved caller.
pub async fn search(
    state: &AppState,
    caller: &Caller,
    query: &SearchQuery,
) -> Result<SearchResults> {
    let plan = params::plan(query)?;
    let meaning = if plan.semantic {
        embed::for_query(state, &plan.q).await?
    } else {
        None
    };
    ranked(state, caller, &plan, meaning.as_ref()).await
}

/// [`search`] with `embedder` in place of the configured one.
#[cfg(test)]
pub(crate) async fn search_embedded(
    state: &AppState,
    caller: &Caller,
    query: &SearchQuery,
    embedder: &embed::Embedder,
) -> Result<SearchResults> {
    let plan = params::plan(query)?;
    let schema = embed::schema(&mut *state.db()?.pool().acquire().await?).await?;
    let meaning = match schema {
        Some(schema) if plan.semantic => embed::with(embedder, schema, &plan.q).await,
        Some(_) | None => None,
    };
    ranked(state, caller, &plan, meaning.as_ref()).await
}

async fn ranked(
    state: &AppState,
    caller: &Caller,
    plan: &params::Plan,
    meaning: Option<&Meaning>,
) -> Result<SearchResults> {
    let found = sql::run(state, caller, plan, meaning).await?;
    let list = ListQuery {
        limit: plan.list.limit,
        cursor: None,
    };
    let page = Page::from_rows(found.rows, &list, |row| (row.score, row.id))?;
    let authors = authors(state, &page.items).await?;
    let items = page
        .items
        .into_iter()
        .map(|row| hit(&authors, row))
        .collect();
    Ok(SearchResults {
        items,
        next_cursor: page.next_cursor,
        partial: found.partial,
        fuzzy: found.trigrams.name().to_owned(),
        semantic: meaning.is_some(),
    })
}

async fn authors(state: &AppState, rows: &[sql::Row]) -> Result<HashMap<Uuid, Value>> {
    let ids: Vec<Uuid> = rows.iter().filter_map(|row| row.created_by).collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let found: Vec<(Uuid, Option<Value>)> =
        sqlx::query_as("SELECT x, omz.docs_person_json(x) FROM unnest($1::uuid[]) AS x")
            .bind(&ids)
            .fetch_all(state.db()?.pool())
            .await?;
    Ok(found
        .into_iter()
        .filter_map(|(id, person)| person.map(|person| (id, person)))
        .collect())
}

fn hit(authors: &HashMap<Uuid, Value>, row: sql::Row) -> SearchHit {
    let title_highlights = highlight::title_ranges(&row.title_marked, &row.title);
    let snippet = highlight::snippet(&row.body_marked);
    SearchHit {
        author: row.created_by.and_then(|id| authors.get(&id).cloned()),
        score: row.score,
        title_highlights,
        snippet,
        matched: row.matched,
        page: SearchPage {
            id: row.id,
            title: row.title,
            icon: row.icon,
            space_key: row.space_key,
            space_name: row.space_name,
            parent_id: row.parent_id,
            status: row.status,
            edited_at: row.edited_at,
        },
    }
}

fn bad(message: &str) -> Error {
    Error::BadRequest {
        code: "docs_bad_query",
        message: message.to_owned(),
    }
}
