//! Link cards and the image proxy. Public pages are previewed under the SSRF policy and cached; links into this
//! server are answered from the database for this caller and never fetched. Preview images and favicons come
//! back as signed same-origin proxy paths, and the proxy fetches only what this server signed. The card routes
//! always answer 200 (`null` means a plain link); the image route answers bytes or an error.

mod batch;
pub mod cache;
pub mod fetch;
pub mod html;
pub mod policy;
mod query;
pub mod sign;
pub mod walls;
pub mod web;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use tokio::time::Instant;
use url::Url;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

pub use query::UnfurlQuery;

use crate::caller::Caller;
use crate::db::acl;
use cache::{Reach, caches};
use fetch::{Image, Policy};
use html::{SUMMARY_CHARS, TITLE_CHARS, clip};
use web::{Budget, WebPreview};

#[cfg(test)]
mod extras_pg_tests;
#[cfg(test)]
mod pg_tests;

/// Longer `?url=` values answer `null`.
pub const MAX_UNFURL_URL: usize = 8192;
/// Cache-missing page fetches per person per minute (over: `null`, not cached).
pub const FETCHES_PER_MINUTE: u32 = 60;
/// Image fetches per person per minute (over: 429 `docs_rate_limited`).
pub const IMAGE_FETCHES_PER_MINUTE: u32 = 300;
/// Entries one batch or sign call may carry, and distinct URLs one batch may fetch.
pub const MAX_BATCH: usize = 100;
pub const MAX_DISTINCT: usize = 20;
pub const BATCH_DEADLINE: Duration = Duration::from_millis(5500);
const BATCH_CONCURRENCY: usize = 6;
pub const IMAGE_TIMEOUT: Duration = Duration::from_secs(5);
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
    /// A signed same-origin proxy path (`/api/v1/docs/unfurl/image?u=…&sig=…`)
    pub image: Option<String>,
    /// A signed same-origin proxy path
    pub favicon_url: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub site_name: Option<String>,
    pub fetched_at: DateTime<Utc>,
    /// An internal link you cannot open: no title is given
    pub restricted: bool,
    /// The page, when the link is to a page you can view
    pub page_id: Option<Uuid>,
}

/// Links to preview or sign.
#[derive(Debug, Deserialize, ToSchema)]
#[schema(as = DocsUnfurlUrls)]
pub struct UrlsIn {
    /// At most 100 entries
    pub urls: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsUnfurlBatch)]
pub struct BatchOut {
    /// Keyed by each URL exactly as sent; null means render a plain link
    #[schema(value_type = BTreeMap<String, LinkPreview>)]
    pub previews: BTreeMap<String, Option<LinkPreview>>,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsUnfurlSigned)]
pub struct SignOut {
    /// Keyed by each URL exactly as sent; null means the URL policy refused it
    pub urls: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ImageQuery {
    /// The image URL exactly as signed
    pub u: Option<String>,
    /// Its signature
    pub sig: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    paths(unfurl_get, unfurl_batch, unfurl_sign, unfurl_image),
    components(schemas(LinkPreview, Provider, UrlsIn, BatchOut, SignOut))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/unfurl", get(unfurl_get))
        .route("/api/v1/docs/unfurl/batch", post(unfurl_batch))
        .route("/api/v1/docs/unfurl/sign", post(unfurl_sign))
        .route("/api/v1/docs/unfurl/image", get(unfurl_image))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/unfurl", operation_id = "docs.unfurl", tag = "docs",
    summary = "Preview a link as a card",
    description = "Answers a link card for `url`, or null when the link should render plain. Links into this \
server (`/app/docs/{space}/{page}`, `/docs/{space}/{page}`, `/d/{page}`, relative or on this server's domain) are \
answered for you from the database: a page you cannot open comes back restricted with no title. Other links are \
fetched under the SSRF policy (http/https on 80/443, public addresses only, at most 3 redirects, 5 s, head only) \
and cached for every caller (24 h, failures 1 h); sign-in walls and challenge or error pages answer null. image and \
favicon_url are signed proxy paths. At most 60 uncached fetches per person per minute (past it: null). \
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

#[utoipa::path(post, path = "/api/v1/docs/unfurl/batch", operation_id = "docs.unfurl_batch", tag = "docs",
    summary = "Preview many links at once",
    description = "Answers docs.unfurl's card for every URL in urls (at most 100 entries, 20 distinct), keyed by \
each URL exactly as sent; null means render a plain link. Internal links are answered for you from the database; \
public pages are fetched at most 6 at a time, from the shared cache when warm, all within about 5.5 s (a slower \
page answers null now and is cached for the next call). Writes nothing. Errors: 400 over the caps, 403 without \
docs:read.",
    request_body = UrlsIn,
    extensions(("x-omz-read-only" = json!(true))),
    responses((status = 200, body = BatchOut)))]
async fn unfurl_batch(
    State(state): State<AppState>,
    caller: Caller,
    Json(body): Json<UrlsIn>,
) -> Result<Response> {
    caller.read()?;
    let out = batch_with(&state, &caller, Policy::Public, body.urls).await?;
    Ok((
        [(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        )],
        Json(out),
    )
        .into_response())
}

#[utoipa::path(post, path = "/api/v1/docs/unfurl/sign", operation_id = "docs.unfurl_sign", tag = "docs",
    summary = "Sign image links for the proxy",
    description = "Answers, for each external image URL in urls (at most 100), the same-origin proxy path a \
browser may load (`/api/v1/docs/unfurl/image?u=…&sig=…`), keyed by each URL exactly as sent; null means the SSRF \
policy refuses it (not http/https on 80/443, an address literal, localhost or this server's own domain). Fetches \
nothing and writes nothing. Errors: 400 over 100 urls, 403 without docs:read.",
    request_body = UrlsIn,
    extensions(("x-omz-read-only" = json!(true))),
    responses((status = 200, body = SignOut)))]
async fn unfurl_sign(
    State(state): State<AppState>,
    caller: Caller,
    Json(body): Json<UrlsIn>,
) -> Result<Json<SignOut>> {
    caller.read()?;
    sign_all(&state, body.urls).await.map(Json)
}

#[utoipa::path(get, path = "/api/v1/docs/unfurl/image", operation_id = "docs.unfurl_image", tag = "docs",
    summary = "Load a signed preview image",
    description = "Answers the image behind a path this server signed (a card's image or favicon_url, or \
docs.unfurl_sign): PNG, JPEG, GIF, WebP, AVIF or ICO only, sniffed from the bytes (never SVG), at most 5 MiB, \
fetched under the SSRF policy within 5 s and cached (24 h; failures 1 h). The reply is inert: the sniffed type, \
nosniff, a deny-all CSP and same-origin only. Errors: 403 without docs:read; 404 for a bad signature, a refused \
or failed fetch and anything not an image; 429 docs_rate_limited past 300 uncached images per person per minute.",
    params(ImageQuery),
    responses((status = 200, description = "PNG, JPEG, GIF, WebP, AVIF or ICO bytes")))]
async fn unfurl_image(
    State(state): State<AppState>,
    caller: Caller,
    Query(query): Query<ImageQuery>,
) -> Result<Response> {
    caller.read()?;
    match image_with(
        &state,
        &caller,
        Policy::Public,
        &query,
        IMAGE_FETCHES_PER_MINUTE,
    )
    .await
    {
        Ok(image) => Ok(image_reply(&image)),
        Err(error @ Error::Domain { status, .. }) if status == StatusCode::TOO_MANY_REQUESTS => {
            Ok((
                [(header::RETRY_AFTER, HeaderValue::from_static("60"))],
                error,
            )
                .into_response())
        }
        Err(error) => Err(error),
    }
}

/// The card for `raw` as `caller` sees it, fetching under `policy` through the shared cache.
pub async fn one(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    raw: &str,
) -> Result<Option<LinkPreview>> {
    preview_for(state, caller, policy, raw).await
}

async fn preview_for(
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
    let blocked: Vec<String> = domain.into_iter().collect();
    let names: Vec<&str> = blocked.iter().map(String::as_str).collect();
    let Some(safe) = policy::check(raw, &names) else {
        return Ok(None);
    };
    let reach = Reach { policy, blocked };
    let found = caches(state)
        .web_preview(&safe, reach, caller.person_id(), FETCHES_PER_MINUTE)
        .await;
    let Some(found) = found else {
        return Ok(None);
    };
    let key = sign::key(state).await?;
    Ok(Some(card(raw, &found, Some(&key))))
}

/// The cards for a batch of links, keyed by each URL as sent.
pub async fn batch_with(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    urls: Vec<String>,
) -> Result<BatchOut> {
    let found = batch::previews(state, caller, policy, batch::distinct(&urls)?).await;
    let previews = urls
        .into_iter()
        .map(|u| {
            let card = found.get(&u).cloned().flatten();
            (u, card)
        })
        .collect();
    Ok(BatchOut { previews })
}

/// Signed proxy paths for external image URLs (null where the policy refuses one).
pub async fn sign_all(state: &AppState, urls: Vec<String>) -> Result<SignOut> {
    if urls.len() > MAX_BATCH {
        return Err(batch::too_many(format!("at most {MAX_BATCH} urls")));
    }
    let key = sign::key(state).await?;
    let blocked: Vec<&str> = state.config().domain.iter().map(String::as_str).collect();
    let urls = urls
        .into_iter()
        .map(|u| {
            let signed = sign::sign_url(&key, &u, &blocked);
            (u, signed)
        })
        .collect();
    Ok(SignOut { urls })
}

/// The image behind a signed path, fetched under `policy` with `limit` uncached fetches per person per minute.
/// A bad signature, a refused URL, a failed fetch and a non-image are one 404.
pub async fn image_with(
    state: &AppState,
    caller: &Caller,
    policy: Policy,
    query: &ImageQuery,
    limit: u32,
) -> Result<Arc<Image>> {
    let key = sign::key(state).await?;
    let (u, sig) = (
        query.u.as_deref().unwrap_or_default(),
        query.sig.as_deref().unwrap_or_default(),
    );
    if !sign::verify(&key, u, sig) {
        return Err(image_missing());
    }
    let caches = caches(state);
    if let Some(hit) = caches.cached_image(u) {
        return hit.ok_or_else(image_missing);
    }
    if !caches.allow_image(caller.person_id(), limit) {
        return Err(rate_limited());
    }
    let blocked: Vec<&str> = state.config().domain.iter().map(String::as_str).collect();
    match fetch::image(policy, u, &blocked, Instant::now() + IMAGE_TIMEOUT).await {
        Ok(image) => {
            let image = Arc::new(image);
            caches.remember(u, Some(Arc::clone(&image)));
            Ok(image)
        }
        Err(error) => {
            tracing::debug!(?error, "docs: proxy image refused");
            if !error.is_timeout() {
                caches.remember(u, None);
            }
            Err(image_missing())
        }
    }
}

/// The image with headers that keep it inert: the sniffed type, `nosniff`, no scripts, same-origin only.
pub fn image_reply(image: &Image) -> Response {
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static(image.mime())),
        (
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=86400, immutable"),
        ),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
        (
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'"),
        ),
        (
            HeaderName::from_static("cross-origin-resource-policy"),
            HeaderValue::from_static("same-origin"),
        ),
        (
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ),
    ];
    (headers, image.bytes.clone()).into_response()
}

/// One 404 for every image the proxy will not serve.
pub fn image_missing() -> Error {
    Error::NotFound { what: "image" }
}

/// Past the per-person image budget.
pub fn rate_limited() -> Error {
    Error::Domain {
        status: StatusCode::TOO_MANY_REQUESTS,
        code: "docs_rate_limited",
        message: "too many link-preview image fetches in the last minute".to_owned(),
        hint: "Wait for Retry-After (60 s) and load the image again.",
    }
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
        image: None,
        favicon_url: None,
        image_width: None,
        image_height: None,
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

/// The card of a public page, uncached and without images, or `None` (refused, failed, or nothing to show).
pub async fn web(policy: Policy, raw: &str, blocked: &[&str]) -> Option<LinkPreview> {
    let found = web::preview(policy, raw, blocked, Budget::page()).await?;
    Some(card(raw, &found, None))
}

// The preview re-bound to the URL as sent, its image and favicon signed now (none without a key).
fn card(raw: &str, found: &WebPreview, key: Option<&sign::Key>) -> LinkPreview {
    let signed = |u: &Option<String>| key.zip(u.as_deref()).map(|(k, u)| sign::proxied(k, u));
    let image = signed(&found.image);
    LinkPreview {
        url: raw.to_owned(),
        canonical_url: found.canonical_url.clone(),
        provider: Provider::Web,
        provider_label: found.domain.clone(),
        kind: found.kind.clone(),
        title: Some(found.title.clone()),
        summary: found.summary.clone(),
        image_width: image.as_ref().and(found.image_width),
        image_height: image.as_ref().and(found.image_height),
        image,
        favicon_url: signed(&found.favicon),
        site_name: found.site_name.clone(),
        fetched_at: found.fetched_at,
        restricted: false,
        page_id: None,
    }
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::internal;
    use super::web::kind;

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
