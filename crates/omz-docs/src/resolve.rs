//! `GET /api/v1/docs/resolve?url=`: the page a link names, when you can view it. This server's page links
//! (`/docs/pages/{id}`, `/docs/d/{id}`), the older `/app/docs/{key}/{id}`, `/d/{id}` and `omegastar://docs/…`
//! forms and a bare id.

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::page_reads::{self, PageRef};

/// The longest link resolved.
pub const MAX_URL: usize = 8192;

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ResolveQuery {
    /// The link (at most 8192 characters).
    pub url: Option<String>,
}

/// Unknown and hidden pages answer the same: `page: null, restricted: false`.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsResolved)]
pub struct Resolved {
    pub page: Option<PageRef>,
    /// Always false: whether a page you cannot view exists is never revealed.
    pub restricted: bool,
}

/// What a link names.
#[derive(Debug, PartialEq, Eq)]
pub enum Target {
    Page(Uuid),
}

#[utoipa::path(get, path = "/api/v1/docs/resolve", operation_id = "docs.resolve", tag = "docs",
    summary = "Find the page a link points to",
    description = "Find the page a link names, when you can view it: this server's page links (/docs/pages/{id}, \
/docs/d/{id}), the older /app/docs/{key}/{id}, /d/{id} and omegastar://docs/{key}/{id} forms and a bare page \
id. Answers page (id, title, icon, space_key) or null; restricted is always false, so \
an unknown page and one you cannot view look the same. 400 bad_request without url or with one over 8192 characters.",
    params(ResolveQuery), responses((status = 200, body = Resolved)))]
async fn resolve(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<ResolveQuery>,
) -> Result<Json<Resolved>> {
    caller.read()?;
    let url = q.url.ok_or_else(|| bad("add ?url=<link>"))?;
    resolve_url(&state, &caller, &url).await.map(Json)
}

fn bad(message: &str) -> Error {
    Error::BadRequest {
        code: "bad_request",
        message: message.to_owned(),
    }
}

/// The page `url` names, as `caller` sees it.
pub async fn resolve_url(state: &AppState, caller: &Caller, url: &str) -> Result<Resolved> {
    if url.len() > MAX_URL {
        return Err(bad("url is at most 8192 characters"));
    }
    let id = target(url).map(|Target::Page(id)| id);
    let page = match id {
        Some(id) => page_reads::summaries(state, caller, &[id], false)
            .await?
            .pop(),
        None => None,
    };
    Ok(Resolved {
        page: page.map(|p| PageRef {
            id: p.id,
            title: p.title,
            icon: p.icon,
            space_key: p.space_key,
        }),
        restricted: false,
    })
}

/// What `link` names; None for anything that is not a docs page link.
pub fn target(link: &str) -> Option<Target> {
    let link = link.trim();
    if let Ok(id) = Uuid::parse_str(link) {
        return Some(Target::Page(id));
    }
    docs(link)
}

fn segments(link: &str) -> Vec<&str> {
    let path = link.split(['?', '#']).next().unwrap_or_default();
    path.split('/').filter(|s| !s.is_empty()).collect()
}

// The segments after the first `name` segment.
fn after<'a>(segs: &'a [&'a str], name: &str) -> Option<&'a [&'a str]> {
    segs.iter()
        .position(|s| *s == name)
        .and_then(|i| segs.get(i.saturating_add(1)..))
}

// `/docs/pages/{id}`, `/docs/d/{id}`, `/app/docs/{key}/{id}`, `omegastar://docs/{key}/{id}`, `/d/{id}`.
fn docs(link: &str) -> Option<Target> {
    let segs = segments(link);
    let rest = after(&segs, "docs").or_else(|| after(&segs, "d"))?;
    rest.iter()
        .take(2)
        .find_map(|s| Uuid::parse_str(s).ok())
        .map(Target::Page)
}

#[derive(OpenApi)]
#[openapi(paths(resolve), components(schemas(Resolved)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/resolve", get(resolve))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Target, target};

    #[test]
    fn links_name_their_pages() {
        let id = Uuid::now_v7();
        for link in [
            id.to_string(),
            format!(" {id} "),
            format!("/docs/pages/{id}"),
            format!("https://omz.example.org/docs/pages/{id}/history#h-abc"),
            format!("https://omz.example.org/docs/d/{id}"),
            format!("/app/docs/ENG/{id}#h-abc"),
            format!("https://omz.example.org/app/docs/_/{id}?x=1"),
            format!("omegastar://docs/ENG/{id}"),
            format!("https://omz.example.org/d/{id}"),
        ] {
            assert_eq!(target(&link), Some(Target::Page(id)), "{link}");
        }
        for none in [
            "https://example.com/somewhere",
            "/docs/pages/not-an-id",
            "/docs/spaces/ENG",
            "",
        ] {
            assert_eq!(target(none), None, "{none}");
        }
    }
}
