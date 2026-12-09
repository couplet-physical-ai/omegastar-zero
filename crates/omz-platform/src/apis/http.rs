use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::Utc;
use omz_core::{Actor, AppState, Page, Result};
use serde_json::{Map, Value};

use super::batch::{self, BatchBody, BatchResult};
use super::query::{self, QueryBody};
use super::records::{self, Api, Hold, Writer, parse_id};
use crate::body::Body;
use crate::settings;

fn permission(slug: &str, access: &str) -> String {
    format!("x.{slug}:{access}")
}

async fn run_query(state: &AppState, api: &Api, body: &QueryBody) -> Result<Json<Page<Value>>> {
    let (sql, sort) = query::select(&api.slug, &api.spec, body)?;
    let rows = records::rows(state.db()?.pool(), sql).await?;
    Ok(Json(query::page(rows, body, &sort)?))
}

pub(crate) async fn list(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Result<Json<Page<Value>>> {
    actor.require(&permission(&slug, "read"))?;
    let api = records::load(state.db()?.pool(), &slug, Hold::Read).await?;
    let body = query::from_params(&api.spec, &params)?;
    run_query(&state, &api, &body).await
}

pub(crate) async fn query(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Body(body): Body<QueryBody>,
) -> Result<Json<Page<Value>>> {
    actor.require(&permission(&slug, "read"))?;
    let api = records::load(state.db()?.pool(), &slug, Hold::Read).await?;
    run_query(&state, &api, &body).await
}

pub(crate) async fn get(
    State(state): State<AppState>,
    actor: Actor,
    Path((slug, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    actor.require(&permission(&slug, "read"))?;
    let pool = state.db()?.pool();
    let api = records::load(pool, &slug, Hold::Read).await?;
    Ok(Json(records::get(pool, &api, parse_id(&id)?).await?))
}

pub(crate) async fn create(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Body(input): Body<Map<String, Value>>,
) -> Result<(StatusCode, Json<Value>)> {
    actor.require(&permission(&slug, "write"))?;
    let mut tx = state.db()?.pool().begin().await?;
    let api = records::load(&mut *tx, &slug, Hold::Write).await?;
    let writer = Writer {
        api: &api,
        actor: &actor,
        now: Utc::now(),
    };
    let row = writer.create(&mut tx, input).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(row)))
}

pub(crate) async fn update(
    State(state): State<AppState>,
    actor: Actor,
    Path((slug, id)): Path<(String, String)>,
    Body(patch): Body<Map<String, Value>>,
) -> Result<Json<Value>> {
    actor.require(&permission(&slug, "write"))?;
    let id = parse_id(&id)?;
    let mut tx = state.db()?.pool().begin().await?;
    let api = records::load(&mut *tx, &slug, Hold::Write).await?;
    let writer = Writer {
        api: &api,
        actor: &actor,
        now: Utc::now(),
    };
    let row = writer.update(&mut tx, id, patch, None).await?;
    tx.commit().await?;
    Ok(Json(row))
}

pub(crate) async fn delete(
    State(state): State<AppState>,
    actor: Actor,
    Path((slug, id)): Path<(String, String)>,
) -> Result<StatusCode> {
    actor.require(&permission(&slug, "write"))?;
    let id = parse_id(&id)?;
    let mut tx = state.db()?.pool().begin().await?;
    let api = records::load(&mut *tx, &slug, Hold::Write).await?;
    let writer = Writer {
        api: &api,
        actor: &actor,
        now: Utc::now(),
    };
    writer.delete(&mut tx, id, None).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn batch(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Body(body): Body<BatchBody>,
) -> Result<Json<BatchResult>> {
    actor.require(&permission(&slug, "write"))?;
    let mut tx = state.db()?.pool().begin().await?;
    let max_ops = settings::max_batch_ops(&mut *tx).await?;
    let api = records::load(&mut *tx, &slug, Hold::Write).await?;
    let writer = Writer {
        api: &api,
        actor: &actor,
        now: Utc::now(),
    };
    let result = batch::run(&mut tx, &writer, body, max_ops).await?;
    tx.commit().await?;
    Ok(Json(result))
}
