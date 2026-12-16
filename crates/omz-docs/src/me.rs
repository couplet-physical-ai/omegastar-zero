//! `docs.me_get`: who you are to docs (the principal keys your access is checked against), your personal space
//! (made on your first call), your counts and the limits this server enforces. The docs shell's first call.

use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Result};
use serde::Serialize;
use tracing::warn;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::limits::{Limits, limits};
use crate::personal;
use crate::stars;

/// You, as People lists you.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsMePerson)]
pub struct MePerson {
    pub id: Uuid,
    pub email: String,
    pub name: String,
}

/// A space named in a reference.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = DocsSpaceRef)]
pub struct SpaceRef {
    pub id: Uuid,
    pub key: String,
    pub name: String,
    pub icon: Option<String>,
}

/// What your lists hold.
#[derive(Debug, Default, Serialize, ToSchema)]
#[schema(as = DocsCounts)]
pub struct Counts {
    /// Pages and spaces you starred and can still view.
    pub starred: i64,
}

/// What `docs.me_get` answers.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsMe)]
pub struct Me {
    pub person: MePerson,
    /// Exactly the keys your access is checked against.
    pub principals: Vec<String>,
    pub super_admin: bool,
    /// Null only when it could not be made just now (the next call tries again).
    pub personal_space: Option<SpaceRef>,
    pub default_space_key: Option<String>,
    pub counts: Counts,
    /// The document schema version writes are validated against.
    pub schema_version: u64,
    pub limits: Limits,
}

#[utoipa::path(get, path = "/api/v1/docs/me", operation_id = "docs.me_get", tag = "docs",
    summary = "Who you are to Docs, your personal space and the server's limits",
    description = "Who you are to Docs: person (id, email, name), principals (exactly the keys page and space \
access is checked against: everyone, person:<id>, your department, teams, groups and roles), super_admin, your \
personal space (a ~name space only you can see, made on your first call here; server admins never see anyone \
else's), default_space_key, counts.starred, schema_version and limits (max_depth, max_content_bytes, \
max_message_bytes, max_table_cells, max_body_bytes, max_copy_pages, max_title_chars) so a client can refuse before \
sending. 403 docs_verified_required for anyone who is not an active person.",
    responses((status = 200, body = Me)))]
async fn me_get(State(state): State<AppState>, caller: Caller) -> Result<Json<Me>> {
    caller.read()?;
    me(&state, &caller).await.map(Json)
}

/// The answer of `docs.me_get`.
pub async fn me(state: &AppState, c: &Caller) -> Result<Me> {
    let p = c.principals();
    let personal_space = match personal::ensure(state, c).await {
        Ok((_, s)) => Some(SpaceRef {
            id: s.id,
            key: s.key,
            name: s.name,
            icon: s.icon,
        }),
        Err(error) => {
            warn!(%error, "docs: could not make the caller's personal space");
            None
        }
    };
    Ok(Me {
        person: MePerson {
            id: p.person_id,
            email: p.email.clone(),
            name: p.name.clone(),
        },
        principals: p.keys.clone(),
        super_admin: c.super_admin(),
        default_space_key: personal_space.as_ref().map(|s| s.key.clone()),
        personal_space,
        counts: Counts {
            starred: stars::visible_count(state, c).await?,
        },
        schema_version: omz_docmodel::schema_version(),
        limits: limits(),
    })
}

#[derive(OpenApi)]
#[openapi(
    paths(me_get),
    components(schemas(Me, MePerson, SpaceRef, Counts, Limits))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/me", get(me_get))
        .with_state(state)
}
