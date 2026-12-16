//! `GET /api/v1/docs/unfurl?url=`: a link card. Public pages are previewed under the SSRF policy; links into this
//! server are answered from the database for this caller and never fetched. Always 200; `null` means a plain link.

pub mod fetch;
pub mod html;
pub mod policy;
mod query;

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::{AppState, Result};
use serde::Serialize;
use tokio::time::Instant;
use url::Url;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

pub use query::UnfurlQuery;

use crate::caller::Caller;
use crate::db::acl;
use fetch::Policy;
use html::{SUMMARY_CHARS, TITLE_CHARS, clip};

#[cfg(test)]
mod pg_tests;

/// Longer `?url=` values answer `null`.
pub const MAX_UNFURL_URL: usize = 8192;
/// Page fetches per person per minute (over: `null`).
pub const FETCHES_PER_MINUTE: u32 = 60;
pub const DEADLINE: Duration = Duration::from_secs(5);
const DOCS_LABEL: &str = "Docs";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    Web,
    Docs,
}

/// A link card.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[schema(as = DocsLinkPreview)]
pub struct LinkPreview {
    pub url: String,
    pub canonical_url: String,
    pub provider: Provider,
    pub provider_label: String,
    pub kind: String,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub site_name: Option<String>,
    pub fetched_at: DateTime<Utc>,
    /// An internal link you cannot open: no title is given
    pub restricted: bool,
    /// The page, when the link is to a page you can view
    pub page_id: Option<Uuid>,
}

#[derive(OpenApi)]
#[openapi(paths(unfurl_get), components(schemas(LinkPreview, Provider)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/unfurl", get(unfurl_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/unfurl", operation_id = "docs.unfurl", tag = "docs",
    summary = "Preview a link as a card",
    description = "Answers a link card for `url`, or null when the link should render plain. Links into this \
server (`/app/docs/{space}/{page}`, `/docs/{space}/{page}`, `/d/{page}`, relative or on this server's domain) are \
answered for you from the database: a page you cannot open comes back restricted with no title. Other links are \
fetched under the SSRF policy (http/https on 80/443, public addresses only, at most 3 redirects, 5 s, head only). \
Writes nothing. Errors: 403 without docs:read.",
    params(UnfurlQuery),
    responses((status = 200, body = Option<LinkPreview>, description = "the preview, or null")))]
async fn unfurl_get(
    State(state): State<AppState>,
    caller: Caller,
    Query(query): Query<UnfurlQuery>,
) -> Result<Response> {
    caller.read()?;
    let preview = one(
        &state,
        &caller,
        Policy::Public,
        query.url.as_deref().unwrap_or_default(),
    )
    .await?;
    let cache = if preview.is_some() {
        "private, max-age=300"
    } else {
        "private, max-age=60"
    };
    Ok((
        [(header::CACHE_CONTROL, HeaderValue::from_static(cache))],
        Json(preview),
    )
        .into_response())
}

/// The card for `raw` as `caller` sees it, fetching under `policy`.
pub async fn one(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    raw: &str,
) -> Result<Option<LinkPreview>> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_UNFURL_URL {
        return Ok(None);
    }
    let domain = state.config().domain.clone();
    if let Some(link) = internal(domain.as_deref(), raw) {
        return match link {
            Some(page) => doc(state, caller, raw, page).await.map(Some),
            None => Ok(None),
        };
    }
    let blocked: Vec<&str> = domain.iter().map(String::as_str).collect();
    if !allow(state, caller.person_id()) {
        return Ok(None);
    }
    Ok(web(policy, raw, &blocked).await)
}

/// `None`: not a link into this server. `Some(None)`: internal but not a page.
pub fn internal(domain: Option<&str>, raw: &str) -> Option<Option<Uuid>> {
    if raw.starts_with('/') && !raw.starts_with("//") {
        return Some(page_in(raw));
    }
    let link = Url::parse(raw).ok()?;
    let host = link.host_str()?;
    let ours = domain.is_some_and(|domain| host.eq_ignore_ascii_case(domain));
    ours.then(|| page_in(link.path()))
}

fn page_in(path: &str) -> Option<Uuid> {
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match segments.as_slice() {
        ["app", "docs", _, id, ..] | ["docs", _, id, ..] | ["d", id] => Uuid::parse_str(id).ok(),
        _ => None,
    }
}

async fn doc(state: &AppState, caller: &Caller, raw: &str, page: Uuid) -> Result<LinkPreview> {
    let mut preview = LinkPreview {
        url: raw.to_owned(),
        canonical_url: format!("/d/{page}"),
        provider: Provider::Docs,
        provider_label: DOCS_LABEL.to_owned(),
        kind: "page".to_owned(),
        title: None,
        summary: None,
        site_name: Some(DOCS_LABEL.to_owned()),
        fetched_at: Utc::now(),
        restricted: true,
        page_id: None,
    };
    if acl::page(state, caller, page).await.is_err() {
        return Ok(preview);
    }
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT title, coalesce(content_text, '') FROM omz.docs_pages WHERE id = $1",
    )
    .bind(page)
    .fetch_optional(state.db()?.pool())
    .await?;
    if let Some((title, text)) = row {
        preview.title = Some(clip(&title, TITLE_CHARS));
        preview.summary = Some(clip(&text, SUMMARY_CHARS)).filter(|s| !s.is_empty());
        preview.restricted = false;
        preview.page_id = Some(page);
    }
    Ok(preview)
}

/// The card of a public page, or `None` (refused, failed, or nothing to show).
pub async fn web(policy: Policy, raw: &str, blocked: &[&str]) -> Option<LinkPreview> {
    let fetched = match fetch::page(policy, raw, blocked, Instant::now() + DEADLINE).await {
        Ok(fetched) => fetched,
        Err(error) => {
            tracing::debug!(?error, "docs: unfurl refused");
            return None;
        }
    };
    let head = html::head(&fetched.body);
    let title = head.title.clone()?;
    let canonical = head
        .canonical
        .as_deref()
        .and_then(|link| policy::resolve(link, &fetched.url.url, blocked))
        .filter(|canonical| canonical.domain() == fetched.url.domain())
        .map_or_else(|| fetched.url.key.clone(), |canonical| canonical.key);
    Some(LinkPreview {
        url: raw.to_owned(),
        canonical_url: canonical,
        provider: Provider::Web,
        provider_label: fetched.url.domain().to_owned(),
        kind: kind(head.og_type.as_deref()),
        title: Some(title),
        summary: head.description,
        site_name: head.site_name,
        fetched_at: Utc::now(),
        restricted: false,
        page_id: None,
    })
}

fn kind(og_type: Option<&str>) -> String {
    match og_type.map(str::to_ascii_lowercase).as_deref() {
        Some(t) if t.starts_with("video") => "video",
        Some("article" | "blog" | "news") => "article",
        Some("profile") => "profile",
        _ => "website",
    }
    .to_owned()
}

#[derive(Debug, Default)]
struct Budgets(Mutex<HashMap<Uuid, (i64, u32)>>);

// At most FETCHES_PER_MINUTE page fetches per person per wall-clock minute.
fn allow(state: &AppState, person: Uuid) -> bool {
    let budgets = state.extension(Budgets::default);
    let minute = Utc::now().timestamp().div_euclid(60);
    let mut held = budgets.0.lock().unwrap_or_else(PoisonError::into_inner);
    held.retain(|_, (at, _)| *at == minute);
    let used = held.entry(person).or_insert((minute, 0));
    if used.1 >= FETCHES_PER_MINUTE {
        return false;
    }
    used.1 += 1;
    true
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{internal, kind};

    #[test]
    fn internal_links_are_recognised() {
        let id = Uuid::from_u128(7);
        let domain = Some("work.example.com");
        assert_eq!(
            internal(domain, &format!("/app/docs/ENG/{id}")),
            Some(Some(id))
        );
        assert_eq!(
            internal(domain, &format!("/docs/ENG/{id}?x#y")),
            Some(Some(id))
        );
        assert_eq!(
            internal(domain, &format!("https://WORK.example.com/d/{id}")),
            Some(Some(id))
        );
        assert_eq!(
            internal(domain, "https://work.example.com/app/chat"),
            Some(None)
        );
        assert_eq!(internal(domain, "/d/not-a-uuid"), Some(None));
        assert_eq!(
            internal(domain, &format!("https://other.example.com/d/{id}")),
            None
        );
        assert_eq!(
            internal(None, &format!("https://work.example.com/d/{id}")),
            None
        );
        assert_eq!(
            internal(domain, &format!("//work.example.com/d/{id}")),
            None
        );
        assert_eq!(internal(domain, "mailto:x@example.com"), None);
    }

    #[test]
    fn kinds_follow_open_graph() {
        assert_eq!(kind(Some("Video.Movie")), "video");
        assert_eq!(kind(Some("article")), "article");
        assert_eq!(kind(Some("blog")), "article");
        assert_eq!(kind(Some("news")), "article");
        assert_eq!(kind(Some("profile")), "profile");
        assert_eq!(kind(Some("music.song")), "website");
        assert_eq!(kind(None), "website");
    }
}
