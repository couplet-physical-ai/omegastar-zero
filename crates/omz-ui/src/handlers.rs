use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::actor::ADMIN;
use omz_core::{Actor, AppState, Error, Result, audit};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::layout::{Layout, Source, effective};
use crate::store::{self, DEFAULT_OWNER, Stored};

#[derive(OpenApi)]
#[openapi(
    paths(sidebar_get, default_get, default_put, personal_get, personal_put, personal_delete),
    components(schemas(Layout, Source, Effective, SavedSidebar)),
    tags((name = "ui", description = "The sidebar: the server default and your own layout"))
)]
pub(crate) struct ApiDoc;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/ui/sidebar", get(sidebar_get))
        .route(
            "/api/v1/ui/sidebar/default",
            get(default_get).put(default_put),
        )
        .route(
            "/api/v1/ui/sidebar/personal",
            get(personal_get).put(personal_put).delete(personal_delete),
        )
        .with_state(state)
}

/// The layout that applies to the caller and where it comes from.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct Effective {
    pub(crate) source: Source,
    /// Modules at the top, in order. Modules that are turned off are left out.
    pub(crate) pinned: Vec<String>,
    /// Modules under More, in order. The app puts any other module it shows under More, after these.
    pub(crate) more: Vec<String>,
}

/// A saved layout, or what applies while none is saved.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(crate) struct SavedSidebar {
    /// Whether this layout was saved; `false` gives the built-in default, or an empty personal layout.
    pub(crate) saved: bool,
    pub(crate) pinned: Vec<String>,
    pub(crate) more: Vec<String>,
    pub(crate) updated_at: Option<DateTime<Utc>>,
}

impl SavedSidebar {
    fn new(stored: Option<Stored>, unsaved: Layout) -> Self {
        match stored {
            Some(Stored { layout, updated_at }) => Self {
                saved: true,
                pinned: layout.pinned,
                more: layout.more,
                updated_at: Some(updated_at),
            },
            None => Self {
                saved: false,
                pinned: unsaved.pinned,
                more: unsaved.more,
                updated_at: None,
            },
        }
    }
}

fn signed_in(actor: &Actor) -> Result<()> {
    if *actor == Actor::Anonymous {
        Err(Error::Unauthorized)
    } else {
        Ok(())
    }
}

fn person(actor: &Actor) -> Result<Uuid> {
    actor.person().ok_or(Error::Unauthorized)
}

#[utoipa::path(get, path = "/api/v1/ui/sidebar", operation_id = "ui.sidebar_get", tag = "ui",
    summary = "Show the sidebar layout that applies to you, and whether it is your own, the server default or the built-in one",
    description = "Your own layout wins; a module it leaves out takes its place from the server default, and a module neither names goes under More. The app shows only the modules you may open.",
    responses((status = 200, description = "Your sidebar", body = Effective)))]
pub(crate) async fn sidebar_get(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Effective>> {
    signed_in(&actor)?;
    let pool = state.db()?.pool();
    let default = store::load(pool, DEFAULT_OWNER).await?;
    let personal = match actor.person() {
        Some(id) => store::load(pool, id).await?,
        None => None,
    };
    let (source, layout) = effective(
        personal.as_ref().map(|stored| &stored.layout),
        default.as_ref().map(|stored| &stored.layout),
    );
    let layout = layout.only(|id| {
        state
            .module(id)
            .is_none_or(|module| module.state().is_enabled())
    });
    Ok(Json(Effective {
        source,
        pinned: layout.pinned,
        more: layout.more,
    }))
}

#[utoipa::path(get, path = "/api/v1/ui/sidebar/default", operation_id = "ui.sidebar_default_get", tag = "ui",
    summary = "Show the server's default sidebar layout",
    responses((status = 200, description = "The default; unsaved, it is Tasks, Chat and Docs pinned", body = SavedSidebar)))]
pub(crate) async fn default_get(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<SavedSidebar>> {
    signed_in(&actor)?;
    let stored = store::load(state.db()?.pool(), DEFAULT_OWNER).await?;
    Ok(Json(SavedSidebar::new(stored, Layout::built_in())))
}

#[utoipa::path(put, path = "/api/v1/ui/sidebar/default", operation_id = "ui.sidebar_default_put", tag = "ui",
    summary = "Set the server's default sidebar layout; admins only",
    description = "Applies to everyone without a layout of their own, and to the modules a personal layout leaves out.",
    request_body = Layout,
    responses((status = 200, description = "The saved default", body = SavedSidebar)))]
pub(crate) async fn default_put(
    State(state): State<AppState>,
    actor: Actor,
    Json(layout): Json<Layout>,
) -> Result<Json<SavedSidebar>> {
    actor.require(ADMIN)?;
    layout.validate()?;
    let mut tx = state.db()?.pool().begin().await?;
    let updated_at = store::save(&mut *tx, DEFAULT_OWNER, &layout).await?;
    audit::record(
        &mut *tx,
        &actor,
        "ui.sidebar_default_put",
        "ui.sidebar",
        &json!(layout),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(SavedSidebar::new(
        Some(Stored { layout, updated_at }),
        Layout::default(),
    )))
}

#[utoipa::path(get, path = "/api/v1/ui/sidebar/personal", operation_id = "ui.sidebar_personal_get", tag = "ui",
    summary = "Show your own sidebar layout",
    responses((status = 200, description = "Your layout; `saved` is false while you follow the default", body = SavedSidebar)))]
pub(crate) async fn personal_get(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<SavedSidebar>> {
    let id = person(&actor)?;
    let stored = store::load(state.db()?.pool(), id).await?;
    Ok(Json(SavedSidebar::new(stored, Layout::default())))
}

#[utoipa::path(put, path = "/api/v1/ui/sidebar/personal", operation_id = "ui.sidebar_personal_put", tag = "ui",
    summary = "Set your own sidebar layout; it always beats the server default",
    request_body = Layout,
    responses((status = 200, description = "Your saved layout", body = SavedSidebar)))]
pub(crate) async fn personal_put(
    State(state): State<AppState>,
    actor: Actor,
    Json(layout): Json<Layout>,
) -> Result<Json<SavedSidebar>> {
    let id = person(&actor)?;
    layout.validate()?;
    let updated_at = store::save(state.db()?.pool(), id, &layout).await?;
    Ok(Json(SavedSidebar::new(
        Some(Stored { layout, updated_at }),
        Layout::default(),
    )))
}

#[utoipa::path(delete, path = "/api/v1/ui/sidebar/personal", operation_id = "ui.sidebar_personal_delete", tag = "ui",
    summary = "Drop your own sidebar layout and follow the server default again",
    responses((status = 204, description = "You follow the default")))]
pub(crate) async fn personal_delete(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<StatusCode> {
    let id = person(&actor)?;
    store::remove(state.db()?.pool(), id).await?;
    Ok(StatusCode::NO_CONTENT)
}
