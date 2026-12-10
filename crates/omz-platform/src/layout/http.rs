use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use omz_core::{Actor, AppState, Error, Result, audit};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::types::Json as Stored;
use sqlx::{PgConnection, PgExecutor};
use uuid::Uuid;

use super::model::{
    LAYOUT_SCHEMA, Layout, LayoutInputs, LayoutNode, LayoutOp, MyOverlay, Overlay, OverlayInput,
    OverlayPut, OverlayScope,
};
use super::resolve::{Layer, is_node_id, plugin_layer, resolve};
use crate::apis::spec::ApiSpec;
use crate::audience::Viewer;
use crate::body::Body;
use crate::error::{invalid_spec, signed_in};
use crate::paged::Paged;
use crate::plugins;

const OVERLAY: &str = "SELECT slug, name, scope, audience, priority, enabled, locked, ops, revision, updated_at \
                       FROM omz.platform_layout_overlays";
/// The no-code views a section can be that read a config API through `props.api`.
const API_VIEWS: [&str; 3] = ["os.table", "os.form", "os.record"];

async fn stored_base(conn: impl PgExecutor<'_>) -> Result<Layout> {
    let row: Option<(Stored<Layout>, i64)> =
        sqlx::query_as("SELECT layout, revision FROM omz.platform_layout_base")
            .fetch_optional(conn)
            .await?;
    Ok(row.map_or_else(
        || Layout::empty("empty"),
        |(Stored(layout), revision)| Layout {
            revision: revision.to_string(),
            base: format!("stored-{revision}"),
            ..layout
        },
    ))
}

/// The overlays that apply to `actor`, in resolution order: org, matching audiences, then their own.
async fn overlays_for(
    state: &AppState,
    conn: &mut PgConnection,
    actor: &Actor,
) -> Result<Vec<Overlay>> {
    let shared = sqlx::query_as::<_, Overlay>(sqlx::AssertSqlSafe(format!(
        "{OVERLAY} WHERE enabled AND scope <> 'person' ORDER BY scope = 'audience', priority, slug"
    )))
    .fetch_all(&mut *conn)
    .await?;
    let audiences = shared
        .iter()
        .filter(|o| o.scope != OverlayScope::Org)
        .map(|o| &o.audience);
    let viewer = Viewer::of(state, actor, audiences).await;
    let mut out: Vec<Overlay> = shared
        .into_iter()
        .filter(|o| o.scope == OverlayScope::Org || o.audience.reaches(viewer.as_ref()))
        .collect();
    if let Some(person) = actor.person() {
        let own = sqlx::query_as::<_, Overlay>(sqlx::AssertSqlSafe(format!(
            "{OVERLAY} WHERE person_id = $1"
        )))
        .bind(person)
        .fetch_optional(&mut *conn)
        .await?;
        out.extend(own);
    }
    Ok(out)
}

async fn inputs(state: &AppState, actor: &Actor) -> Result<(Layout, LayoutInputs)> {
    let mut conn = state.db()?.pool().acquire().await?;
    let base = stored_base(&mut *conn).await?;
    let overlays = overlays_for(state, &mut conn, actor).await?;
    let plugins = plugins::inputs_for(state, &mut conn, actor).await?;
    let mut hash = Sha256::new();
    hash.update(base.base.as_bytes());
    for o in &overlays {
        hash.update(format!("|{}:{}", o.slug, o.revision).as_bytes());
    }
    for p in &plugins {
        hash.update(format!("|{}:{}", p.id, p.digest).as_bytes());
    }
    let revision = hex::encode(hash.finalize()).chars().take(16).collect();
    let overlays = overlays
        .into_iter()
        .map(|o| OverlayInput {
            slug: o.slug,
            scope: o.scope,
            revision: o.revision,
            locked: o.locked,
            ops: o.ops,
        })
        .collect();
    let base_version = base.base.clone();
    Ok((
        base,
        LayoutInputs {
            revision,
            base_version,
            overlays,
            plugins,
        },
    ))
}

#[utoipa::path(get, path = "/api/v1/platform/layout", tag = "platform", operation_id = "platform.layout.inputs",
    summary = "The caller's layout inputs: base version, overlays in order and plugins",
    responses((status = 200, body = LayoutInputs)))]
pub(crate) async fn get_inputs(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<LayoutInputs>> {
    signed_in(&actor)?;
    Ok(Json(inputs(&state, &actor).await?.1))
}

#[utoipa::path(get, path = "/api/v1/platform/layout/resolved", tag = "platform", operation_id = "platform.layout.resolved",
    summary = "The caller's layout with every overlay and plugin applied",
    responses((status = 200, body = Layout)))]
pub(crate) async fn get_resolved(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Layout>> {
    signed_in(&actor)?;
    let (base, inputs) = inputs(&state, &actor).await?;
    let layers: Vec<Layer> = inputs
        .overlays
        .into_iter()
        .map(|o| Layer {
            overlay: o.slug,
            ops: o.ops,
            person: o.scope == OverlayScope::Person,
            locked: o.locked,
        })
        .chain(inputs.plugins.iter().filter_map(plugin_layer))
        .collect();
    let resolved = resolve(&base, &layers);
    Ok(Json(Layout {
        revision: inputs.revision,
        ..resolved
    }))
}

#[utoipa::path(get, path = "/api/v1/platform/layout/base", tag = "platform", operation_id = "platform.layout.base",
    summary = "The stored base layout every overlay applies to", responses((status = 200, body = Layout)))]
pub(crate) async fn get_base(State(state): State<AppState>, actor: Actor) -> Result<Json<Layout>> {
    signed_in(&actor)?;
    Ok(Json(stored_base(state.db()?.pool()).await?))
}

async fn live_specs(conn: impl PgExecutor<'_>) -> Result<BTreeMap<String, ApiSpec>> {
    let rows: Vec<(String, Stored<ApiSpec>)> =
        sqlx::query_as("SELECT slug, spec FROM omz.platform_apis WHERE status = 'live'")
            .fetch_all(conn)
            .await?;
    Ok(rows
        .into_iter()
        .map(|(slug, Stored(spec))| (slug, spec))
        .collect())
}

/// Every node id is valid and every no-code view names a live API and fields it has.
fn check_node(node: &LayoutNode, path: &str, apis: &BTreeMap<String, ApiSpec>) -> Result<()> {
    if !is_node_id(&node.id) {
        return Err(invalid_spec(
            &format!("{path}.id"),
            "must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$",
        ));
    }
    if node
        .component
        .as_deref()
        .is_some_and(|c| API_VIEWS.contains(&c))
    {
        let slug = node
            .props
            .get("api")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let spec = apis.get(slug).ok_or_else(|| {
            invalid_spec(&format!("{path}.props.api"), "must name a live config API")
        })?;
        let fields = node
            .props
            .get("fields")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if fields
            .iter()
            .any(|f| f.as_str().is_none_or(|f| !spec.fields.contains_key(f)))
        {
            return Err(invalid_spec(
                &format!("{path}.props.fields"),
                "must list fields of the API",
            ));
        }
    }
    let kids = [
        ("nav", &node.nav),
        ("sections", &node.sections),
        ("children", &node.children),
    ];
    for (key, list) in kids {
        for (i, kid) in list.iter().enumerate() {
            check_node(kid, &format!("{path}.{key}[{i}]"), apis)?;
        }
    }
    Ok(())
}

fn check_ops(ops: &[LayoutOp], apis: &BTreeMap<String, ApiSpec>) -> Result<()> {
    for (i, op) in ops.iter().enumerate() {
        if let LayoutOp::Add { node, .. } = op {
            check_node(node, &format!("ops[{i}].node"), apis)?;
        }
    }
    Ok(())
}

#[utoipa::path(put, path = "/api/v1/platform/layout/base", tag = "platform", operation_id = "platform.layout.base_set",
    summary = "Replace the base layout (admin)", request_body = Layout, responses((status = 200, body = Layout)))]
pub(crate) async fn put_base(
    State(state): State<AppState>,
    actor: Actor,
    Body(layout): Body<Layout>,
) -> Result<Json<Layout>> {
    actor.require("platform:admin")?;
    let mut tx = state.db()?.pool().begin().await?;
    let apis = live_specs(&mut *tx).await?;
    let lists = [("global", &layout.global), ("spaces", &layout.spaces)];
    for (key, list) in lists {
        for (i, node) in list.iter().enumerate() {
            check_node(node, &format!("{key}[{i}]"), &apis)?;
        }
    }
    for (id, page) in &layout.pages {
        check_node(page, &format!("pages.{id}"), &apis)?;
    }
    let stored = Layout {
        schema: LAYOUT_SCHEMA.to_owned(),
        warnings: Vec::new(),
        ..layout
    };
    let revision: i64 = sqlx::query_scalar(
        "INSERT INTO omz.platform_layout_base AS b (layout, revision, updated_by) VALUES ($1, 1, $2) \
         ON CONFLICT (singleton) DO UPDATE SET layout = EXCLUDED.layout, revision = b.revision + 1, \
         updated_at = now(), updated_by = EXCLUDED.updated_by RETURNING revision",
    )
    .bind(Stored(&stored))
    .bind(actor.person())
    .fetch_one(&mut *tx)
    .await?;
    audit::record(
        &mut *tx,
        &actor,
        "platform.layout.base",
        "platform/layout/base",
        &json!({ "revision": revision }),
    )
    .await?;
    let saved = stored_base(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

#[utoipa::path(get, path = "/api/v1/platform/layout/overlays", tag = "platform", operation_id = "platform.layout.overlays",
    summary = "List the org and audience overlays", responses((status = 200, body = Paged<Overlay>)))]
pub(crate) async fn list_overlays(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Paged<Overlay>>> {
    actor.require("platform:read")?;
    let rows = sqlx::query_as::<_, Overlay>(sqlx::AssertSqlSafe(format!(
        "{OVERLAY} WHERE scope <> 'person' ORDER BY scope = 'audience', priority, slug"
    )))
    .fetch_all(state.db()?.pool())
    .await?;
    Ok(Json(Paged::all(rows)))
}

async fn shared_overlay(conn: impl PgExecutor<'_>, slug: &str) -> Result<Overlay> {
    let row = sqlx::query_as::<_, Overlay>(sqlx::AssertSqlSafe(format!(
        "{OVERLAY} WHERE slug = $1 AND scope <> 'person'"
    )))
    .bind(slug)
    .fetch_optional(conn)
    .await?;
    row.ok_or(Error::NotFound { what: "overlay" })
}

#[utoipa::path(get, path = "/api/v1/platform/layout/overlays/{slug}", tag = "platform", operation_id = "platform.layout.overlay",
    summary = "Get an org or audience overlay", params(("slug" = String, Path)), responses((status = 200, body = Overlay)))]
pub(crate) async fn get_overlay(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<Json<Overlay>> {
    actor.require("platform:read")?;
    Ok(Json(shared_overlay(state.db()?.pool(), &slug).await?))
}

fn is_overlay_slug(slug: &str) -> bool {
    let mut chars = slug.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && slug.len() <= 64
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with("person-")
}

#[utoipa::path(put, path = "/api/v1/platform/layout/overlays/{slug}", tag = "platform", operation_id = "platform.layout.overlay_put",
    summary = "Create or replace an org or audience overlay (admin)", params(("slug" = String, Path)),
    request_body = OverlayPut, responses((status = 200, body = Overlay)))]
pub(crate) async fn put_overlay(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Body(put): Body<OverlayPut>,
) -> Result<Json<Overlay>> {
    actor.require("platform:admin")?;
    if !is_overlay_slug(&slug) {
        return Err(invalid_spec(
            "slug",
            "must match ^[a-z0-9][a-z0-9-]{0,63}$ and not start with person-",
        ));
    }
    if put.scope == OverlayScope::Person {
        return Err(invalid_spec(
            "scope",
            "must be org or audience; people edit their own at /api/v1/platform/layout/me",
        ));
    }
    let mut tx = state.db()?.pool().begin().await?;
    check_ops(&put.ops, &live_specs(&mut *tx).await?)?;
    sqlx::query(
        "INSERT INTO omz.platform_layout_overlays AS o (slug, scope, name, audience, priority, enabled, locked, ops, updated_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         ON CONFLICT (slug) DO UPDATE SET scope = EXCLUDED.scope, name = EXCLUDED.name, audience = EXCLUDED.audience, \
         priority = EXCLUDED.priority, enabled = EXCLUDED.enabled, locked = EXCLUDED.locked, ops = EXCLUDED.ops, \
         revision = o.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by WHERE o.scope <> 'person'",
    )
    .bind(&slug)
    .bind(put.scope)
    .bind(&put.name)
    .bind(Stored(&put.audience))
    .bind(put.priority)
    .bind(put.enabled)
    .bind(put.locked)
    .bind(Stored(&put.ops))
    .bind(actor.person())
    .execute(&mut *tx)
    .await?;
    let saved = shared_overlay(&mut *tx, &slug).await?;
    let target = format!("platform/layout/overlays/{slug}");
    audit::record(
        &mut *tx,
        &actor,
        "platform.layout.overlay_put",
        &target,
        &json!({ "revision": saved.revision }),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(saved))
}

#[utoipa::path(delete, path = "/api/v1/platform/layout/overlays/{slug}", tag = "platform", operation_id = "platform.layout.overlay_delete",
    summary = "Delete an org or audience overlay (admin)", params(("slug" = String, Path)),
    responses((status = 204, description = "Deleted")))]
pub(crate) async fn delete_overlay(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<StatusCode> {
    actor.require("platform:admin")?;
    let mut tx = state.db()?.pool().begin().await?;
    let gone = sqlx::query(
        "DELETE FROM omz.platform_layout_overlays WHERE slug = $1 AND scope <> 'person'",
    )
    .bind(&slug)
    .execute(&mut *tx)
    .await?;
    if gone.rows_affected() == 0 {
        return Err(Error::NotFound { what: "overlay" });
    }
    let target = format!("platform/layout/overlays/{slug}");
    audit::record(
        &mut *tx,
        &actor,
        "platform.layout.overlay_delete",
        &target,
        &json!({}),
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn mine(conn: impl PgExecutor<'_>, person: Uuid) -> Result<MyOverlay> {
    let row: Option<(Stored<Vec<LayoutOp>>, i64)> = sqlx::query_as(
        "SELECT ops, revision FROM omz.platform_layout_overlays WHERE person_id = $1",
    )
    .bind(person)
    .fetch_optional(conn)
    .await?;
    Ok(row.map_or(
        MyOverlay {
            ops: Vec::new(),
            revision: 0,
        },
        |(Stored(ops), revision)| MyOverlay { ops, revision },
    ))
}

#[utoipa::path(get, path = "/api/v1/platform/layout/me", tag = "platform", operation_id = "platform.layout.mine",
    summary = "The caller's own layout overlay", responses((status = 200, body = MyOverlay)))]
pub(crate) async fn get_mine(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<MyOverlay>> {
    let person = signed_in(&actor)?;
    Ok(Json(mine(state.db()?.pool(), person).await?))
}

#[utoipa::path(put, path = "/api/v1/platform/layout/me", tag = "platform", operation_id = "platform.layout.mine_set",
    summary = "Replace the caller's own layout overlay", request_body = MyOverlay, responses((status = 200, body = MyOverlay)))]
pub(crate) async fn put_mine(
    State(state): State<AppState>,
    actor: Actor,
    Body(body): Body<MyOverlay>,
) -> Result<Json<MyOverlay>> {
    let person = signed_in(&actor)?;
    let mut tx = state.db()?.pool().begin().await?;
    check_ops(&body.ops, &live_specs(&mut *tx).await?)?;
    sqlx::query(
        "INSERT INTO omz.platform_layout_overlays AS o (slug, scope, person_id, name, ops, updated_by) \
         VALUES ($1, 'person', $2, '', $3, $2) \
         ON CONFLICT (person_id) DO UPDATE SET ops = EXCLUDED.ops, revision = o.revision + 1, updated_at = now()",
    )
    .bind(format!("person-{person}"))
    .bind(person)
    .bind(Stored(&body.ops))
    .execute(&mut *tx)
    .await?;
    let saved = mine(&mut *tx, person).await?;
    audit::record(
        &mut *tx,
        &actor,
        "platform.layout.mine",
        &format!("platform/layout/person/{person}"),
        &json!({ "revision": saved.revision }),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(saved))
}
