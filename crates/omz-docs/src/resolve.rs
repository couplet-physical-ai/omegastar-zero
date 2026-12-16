//! `GET /api/v1/docs/resolve?url=`: the page a link names, when you can view it. This server's page links
//! (`/docs/pages/{id}`, `/docs/d/{id}`), the older `/app/docs/{key}/{id}`, `/d/{id}` and `omegastar://docs/…`
//! forms, a bare id, and imported Confluence links (through the import map, or `/display/{KEY}/{Title}`).

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use url::form_urlencoded;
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
    /// A Confluence page id, resolved through the import map.
    Confluence(String),
    /// A Confluence `/display/{space}/{title}` link.
    Titled {
        space: String,
        title: String,
    },
}

#[utoipa::path(get, path = "/api/v1/docs/resolve", operation_id = "docs.resolve", tag = "docs",
    summary = "Find the page a link points to",
    description = "Find the page a link names, when you can view it: this server's page links (/docs/pages/{id}, \
/docs/d/{id}), the older /app/docs/{key}/{id}, /d/{id} and omegastar://docs/{key}/{id} forms, a bare page id, and \
links to imported Confluence pages. Answers page (id, title, icon, space_key) or null; restricted is always false, so \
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
    let id = match target(url) {
        Some(t) => find(state, caller, t).await?,
        None => None,
    };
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

/// What `link` names; None for anything that is not a docs or Confluence page link.
pub fn target(link: &str) -> Option<Target> {
    let link = link.trim();
    if let Ok(id) = Uuid::parse_str(link) {
        return Some(Target::Page(id));
    }
    confluence(link).or_else(|| docs(link))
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

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

// `…/pages/{id}/…`, `…?pageId={id}`, `…/display/{KEY}/{Title}` on a Confluence site.
fn confluence(link: &str) -> Option<Target> {
    if !link.contains("atlassian.net") && !link.contains("/wiki/") {
        return None;
    }
    let segs = segments(link);
    let in_path = after(&segs, "pages")
        .and_then(|r| r.first())
        .filter(|s| is_digits(s))
        .map(|s| (*s).to_owned());
    if let Some(id) = page_id_param(link).or(in_path) {
        return Some(Target::Confluence(id));
    }
    let rest = after(&segs, "display")?;
    let (space, title) = (rest.first()?, rest.get(1)?);
    let title = form_urlencoded::parse(title.as_bytes())
        .next()
        .map(|(t, _)| t.into_owned())?;
    Some(Target::Titled {
        space: (*space).to_owned(),
        title,
    })
}

fn page_id_param(link: &str) -> Option<String> {
    let query = link
        .split_once('?')?
        .1
        .split('#')
        .next()
        .unwrap_or_default();
    let mut pairs = form_urlencoded::parse(query.as_bytes());
    pairs
        .find(|(k, v)| k == "pageId" && is_digits(v))
        .map(|(_, v)| v.into_owned())
}

async fn find(state: &AppState, caller: &Caller, t: Target) -> Result<Option<Uuid>> {
    match t {
        Target::Page(id) => Ok(Some(id)),
        Target::Confluence(source_id) => imported(state, &source_id).await,
        Target::Titled { space, title } => titled(state, caller, &space, &title).await,
    }
}

async fn imported(state: &AppState, source_id: &str) -> Result<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT target_id FROM omz.docs_import_map \
         WHERE source = 'confluence' AND source_kind = 'page' AND source_id = $1",
    )
    .bind(source_id)
    .fetch_optional(state.db()?.pool())
    .await?)
}

// A visible page of that space with that title (case-insensitive); a hidden namesake never shadows it.
async fn titled(
    state: &AppState,
    caller: &Caller,
    space: &str,
    title: &str,
) -> Result<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT p.id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($3) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($3) sl ON sl.acl_id = s.acl_id \
         WHERE s.key = $1 AND lower(p.title) = lower($2) AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
           AND ($4 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $5) \
         ORDER BY p.id LIMIT 1",
    )
    .bind(space)
    .bind(title.trim())
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(caller.person_id())
    .fetch_optional(state.db()?.pool())
    .await?)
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
        let cf = "https://example.atlassian.net/wiki/spaces/ENG/pages/123456/Runbook";
        assert_eq!(target(cf), Some(Target::Confluence("123456".into())));
        let q = "https://example.atlassian.net/wiki/pages/viewpage.action?pageId=987";
        assert_eq!(target(q), Some(Target::Confluence("987".into())));
        let d = "https://example.atlassian.net/wiki/display/ENG/Site+Runbook%3A+v2";
        assert_eq!(
            target(d),
            Some(Target::Titled {
                space: "ENG".into(),
                title: "Site Runbook: v2".into()
            })
        );
        for none in [
            "https://example.com/somewhere",
            "/docs/pages/not-an-id",
            "/docs/spaces/ENG",
            "",
            "https://example.atlassian.net/wiki/display/ENG",
        ] {
            assert_eq!(target(none), None, "{none}");
        }
    }
}
