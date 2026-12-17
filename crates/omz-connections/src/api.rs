use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{any, delete, get, post, put};
use chrono::{DateTime, Utc};
use omz_core::{Actor, AppState, Error, Result, audit};
use serde::Deserialize;
use serde_json::json;
use sqlx::FromRow;
use uuid::Uuid;

use crate::access::{effective_level, group_ids, is_approver, require_person};
use crate::crypto::encrypt_secret;
use crate::errors::{
    invalid_database_value, invalid_reason, invalid_secret, invalid_status, no_secret_auth,
    request_decided,
};
use crate::notices;
use crate::proxy::{proxy_path, proxy_root, proxy_tool};
use crate::rows::{CallRow, ConnectionRow, GrantRow, RequestRow};
use crate::types::{
    AccessGrant, AccessLevel, AccessRequest, ApprovalInput, Approver, ApproverPage, ApproverSet,
    AuthKind, CallEntry, CallPage, ConnectionCatalog, ConnectionInput, ConnectionSummary,
    GrantInput, GrantPage, MyAccess, MyAccessPage, RequestFilter, RequestInput, RequestPage,
    SecretInput, TargetKind,
};
use crate::validation::validate_connection;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/connections",
            get(list_connections).post(create_connection),
        )
        .route(
            "/api/v1/connections/{slug}",
            get(get_connection)
                .put(update_connection)
                .delete(delete_connection),
        )
        .route("/api/v1/connections/{slug}/secret", put(set_secret))
        .route(
            "/api/v1/connections/{slug}/approvers",
            get(list_approvers).put(set_approvers),
        )
        .route(
            "/api/v1/connections/requests",
            get(list_requests).post(create_request),
        )
        .route(
            "/api/v1/connections/requests/{id}/approve",
            post(approve_request),
        )
        .route("/api/v1/connections/requests/{id}/deny", post(deny_request))
        .route(
            "/api/v1/connections/requests/{id}",
            delete(withdraw_request),
        )
        .route(
            "/api/v1/connections/grants",
            get(list_grants).post(create_grant),
        )
        .route("/api/v1/connections/grants/{id}", delete(revoke_grant))
        .route("/api/v1/connections/my-access", get(my_access))
        .route("/api/v1/connections/call-log", get(call_log))
        .route("/api/v1/connections/{slug}/proxy", any(proxy_root))
        .route("/api/v1/connections/{slug}/proxy/{*path}", any(proxy_path))
        .route("/api/v1/connections/{slug}/proxy-call", post(proxy_tool))
        .with_state(state)
}

#[utoipa::path(
    get,
    path = "/api/v1/connections",
    operation_id = "connections.list",
    tag = "connections",
    summary = "List the service catalogue and the caller's access",
    responses((status = 200, body = ConnectionCatalog))
)]
pub(crate) async fn list_connections(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<ConnectionCatalog>> {
    actor.require("connections:read")?;
    let rows: Vec<ConnectionRow> = sqlx::query_as(
        "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext \
         FROM omz.connections ORDER BY name, slug",
    )
    .fetch_all(state.db()?.pool())
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(summary(&state, &actor, row).await?);
    }
    Ok(Json(ConnectionCatalog {
        items,
        next_cursor: None,
        can_admin: actor.can("connections:admin"),
    }))
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/{slug}",
    operation_id = "connections.get",
    tag = "connections",
    summary = "Get service metadata without its secret",
    params(("slug" = String, Path, description = "Service slug")),
    responses((status = 200, body = ConnectionSummary))
)]
pub(crate) async fn get_connection(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<Json<ConnectionSummary>> {
    actor.require("connections:read")?;
    let row = find_connection(&state, &slug).await?;
    Ok(Json(summary(&state, &actor, row).await?))
}

#[utoipa::path(
    post,
    path = "/api/v1/connections",
    operation_id = "connections.create",
    tag = "connections",
    summary = "Create a service catalogue entry",
    request_body = ConnectionInput,
    responses((status = 201, body = ConnectionSummary))
)]
pub(crate) async fn create_connection(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<ConnectionInput>,
) -> Result<(StatusCode, Json<ConnectionSummary>)> {
    actor.require("connections:admin")?;
    let creator = require_person(&actor)?;
    validate_connection(&input)?;
    let id = Uuid::now_v7();
    let mut transaction = state.db()?.pool().begin().await?;
    let row: ConnectionRow = sqlx::query_as(
        "INSERT INTO omz.connections \
         (id, name, slug, description, base_url, auth_kind, auth_parameter, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
         RETURNING id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext",
    )
    .bind(id)
    .bind(&input.name)
    .bind(&input.slug)
    .bind(&input.description)
    .bind(&input.base_url)
    .bind(input.auth_kind.as_str())
    .bind(&input.auth_parameter)
    .bind(creator)
    .fetch_one(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.create",
        &format!("connection:{}", row.slug),
        &json!({"name": row.name, "auth_kind": row.auth_kind}),
    )
    .await?;
    transaction.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(summary(&state, &actor, row).await?),
    ))
}

#[utoipa::path(
    put,
    path = "/api/v1/connections/{slug}",
    operation_id = "connections.update",
    tag = "connections",
    summary = "Update service metadata",
    params(("slug" = String, Path, description = "Service slug")),
    request_body = ConnectionInput,
    responses((status = 200, body = ConnectionSummary))
)]
pub(crate) async fn update_connection(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Json(input): Json<ConnectionInput>,
) -> Result<Json<ConnectionSummary>> {
    actor.require("connections:admin")?;
    validate_connection(&input)?;
    let current = find_connection(&state, &slug).await?;
    let mut transaction = state.db()?.pool().begin().await?;
    let row: ConnectionRow = sqlx::query_as(
        "UPDATE omz.connections SET name = $2, slug = $3, description = $4, base_url = $5, \
         auth_kind = $6, auth_parameter = $7, \
         secret_ciphertext = CASE WHEN $6 = 'none' THEN NULL ELSE secret_ciphertext END, \
         updated_at = now() WHERE id = $1 \
         RETURNING id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext",
    )
    .bind(current.id)
    .bind(&input.name)
    .bind(&input.slug)
    .bind(&input.description)
    .bind(&input.base_url)
    .bind(input.auth_kind.as_str())
    .bind(&input.auth_parameter)
    .fetch_one(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.update",
        &format!("connection:{}", row.slug),
        &json!({"name": row.name, "auth_kind": row.auth_kind}),
    )
    .await?;
    transaction.commit().await?;
    Ok(Json(summary(&state, &actor, row).await?))
}

#[utoipa::path(
    delete,
    path = "/api/v1/connections/{slug}",
    operation_id = "connections.delete",
    tag = "connections",
    summary = "Delete a service from the catalogue",
    params(("slug" = String, Path, description = "Service slug")),
    responses((status = 204, description = "Deleted"))
)]
pub(crate) async fn delete_connection(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<StatusCode> {
    actor.require("connections:admin")?;
    let connection = find_connection(&state, &slug).await?;
    let mut transaction = state.db()?.pool().begin().await?;
    sqlx::query("DELETE FROM omz.connections WHERE id = $1")
        .bind(connection.id)
        .execute(&mut *transaction)
        .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.delete",
        &format!("connection:{}", connection.slug),
        &json!({"name": connection.name}),
    )
    .await?;
    transaction.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, serde::Serialize, utoipa::ToSchema)]
pub(crate) struct SecretResult {
    secret_set: bool,
}

#[utoipa::path(
    put,
    path = "/api/v1/connections/{slug}/secret",
    operation_id = "connections.secret_set",
    tag = "connections",
    summary = "Replace the encrypted upstream secret",
    params(("slug" = String, Path, description = "Service slug")),
    request_body = SecretInput,
    responses((status = 200, body = SecretResult))
)]
pub(crate) async fn set_secret(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Json(input): Json<SecretInput>,
) -> Result<Json<SecretResult>> {
    actor.require("connections:admin")?;
    if input.secret.is_empty() {
        return Err(invalid_secret());
    }
    let connection = find_connection(&state, &slug).await?;
    if connection.auth_kind == AuthKind::None.as_str() {
        return Err(no_secret_auth());
    }
    let ciphertext = encrypt_secret(&state, &input.secret).await?;
    let mut transaction = state.db()?.pool().begin().await?;
    sqlx::query(
        "UPDATE omz.connections SET secret_ciphertext = $2, updated_at = now() WHERE id = $1",
    )
    .bind(connection.id)
    .bind(ciphertext)
    .execute(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.secret.set",
        &format!("connection:{}", connection.slug),
        &json!({"secret_set": true}),
    )
    .await?;
    transaction.commit().await?;
    Ok(Json(SecretResult { secret_set: true }))
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/{slug}/approvers",
    operation_id = "connections.approvers_list",
    tag = "connections",
    summary = "List people and groups allowed to approve requests",
    params(("slug" = String, Path, description = "Service slug")),
    responses((status = 200, body = ApproverPage))
)]
pub(crate) async fn list_approvers(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
) -> Result<Json<ApproverPage>> {
    actor.require("connections:admin")?;
    let connection = find_connection(&state, &slug).await?;
    let rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT target_kind, target_id FROM omz.connections_approvers \
         WHERE connection_id = $1 ORDER BY target_kind, target_id",
    )
    .bind(connection.id)
    .fetch_all(state.db()?.pool())
    .await?;
    let approvers = rows
        .into_iter()
        .map(|(kind, target_id)| {
            Ok(Approver {
                target_kind: target_kind(&kind)?,
                target_id,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Json(ApproverPage {
        items: approvers,
        next_cursor: None,
    }))
}

#[utoipa::path(
    put,
    path = "/api/v1/connections/{slug}/approvers",
    operation_id = "connections.approvers_set",
    tag = "connections",
    summary = "Replace the approvers for a service",
    params(("slug" = String, Path, description = "Service slug")),
    request_body = ApproverSet,
    responses((status = 200, body = ApproverPage))
)]
pub(crate) async fn set_approvers(
    State(state): State<AppState>,
    actor: Actor,
    Path(slug): Path<String>,
    Json(set): Json<ApproverSet>,
) -> Result<Json<ApproverPage>> {
    actor.require("connections:admin")?;
    let connection = find_connection(&state, &slug).await?;
    let mut transaction = state.db()?.pool().begin().await?;
    sqlx::query("DELETE FROM omz.connections_approvers WHERE connection_id = $1")
        .bind(connection.id)
        .execute(&mut *transaction)
        .await?;
    for person in &set.people {
        insert_approver(&mut transaction, connection.id, TargetKind::Person, *person).await?;
    }
    for group in &set.groups {
        insert_approver(&mut transaction, connection.id, TargetKind::Group, *group).await?;
    }
    let targets = json!({"people": set.people, "groups": set.groups});
    audit::record(
        &mut *transaction,
        &actor,
        "connections.approvers.set",
        &format!("connection:{}", connection.slug),
        &targets,
    )
    .await?;
    transaction.commit().await?;
    let approvers = set
        .people
        .into_iter()
        .map(|target_id| Approver {
            target_kind: TargetKind::Person,
            target_id,
        })
        .chain(set.groups.into_iter().map(|target_id| Approver {
            target_kind: TargetKind::Group,
            target_id,
        }))
        .collect();
    Ok(Json(ApproverPage {
        items: approvers,
        next_cursor: None,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/connections/requests",
    operation_id = "connections.request_access",
    tag = "connections",
    summary = "Request access to a service",
    request_body = RequestInput,
    responses((status = 201, body = AccessRequest))
)]
pub(crate) async fn create_request(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<RequestInput>,
) -> Result<(StatusCode, Json<AccessRequest>)> {
    actor.require("connections:read")?;
    let requester = require_person(&actor)?;
    if input.reason.trim().is_empty() || input.reason.len() > 2000 {
        return Err(invalid_reason());
    }
    let connection = find_connection(&state, &input.connection_slug).await?;
    let id = Uuid::now_v7();
    let mut transaction = state.db()?.pool().begin().await?;
    let row: RequestRow = sqlx::query_as(
        "INSERT INTO omz.connections_requests \
         (id, requester, connection_id, level, reason, status) \
         VALUES ($1, $2, $3, $4, $5, 'pending') \
         RETURNING id, requester, connection_id, \
         (SELECT slug FROM omz.connections WHERE id = $3) AS connection_slug, \
         level, reason, status, decided_by, created_at, decided_at",
    )
    .bind(id)
    .bind(requester)
    .bind(connection.id)
    .bind(input.level.as_str())
    .bind(&input.reason)
    .fetch_one(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.request.create",
        &format!("request:{id}"),
        &json!({"connection": connection.slug, "level": input.level, "reason": input.reason}),
    )
    .await?;
    transaction.commit().await?;
    notices::requested(&state, &row).await;
    Ok((
        StatusCode::CREATED,
        Json(request_data(
            row,
            RequestVisibility::Requester,
            Some(requester),
        )?),
    ))
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/requests",
    operation_id = "connections.requests_list",
    tag = "connections",
    summary = "List requests visible to the caller",
    params(("status" = Option<String>, Query, description = "Optional request status")),
    responses((status = 200, body = RequestPage))
)]
pub(crate) async fn list_requests(
    State(state): State<AppState>,
    actor: Actor,
    Query(filter): Query<RequestFilter>,
) -> Result<Json<RequestPage>> {
    actor.require("connections:read")?;
    if filter
        .status
        .as_deref()
        .is_some_and(|status| !matches!(status, "pending" | "approved" | "denied"))
    {
        return Err(invalid_status());
    }
    let requester = actor.person();
    let rows: Vec<RequestRow> = sqlx::query_as(
        "SELECT r.id, r.requester, r.connection_id, c.slug AS connection_slug, \
         r.level, r.reason, r.status, r.decided_by, r.created_at, r.decided_at \
         FROM omz.connections_requests r JOIN omz.connections c ON c.id = r.connection_id \
         WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200",
    )
    .bind(&filter.status)
    .fetch_all(state.db()?.pool())
    .await?;
    let mut visible = Vec::new();
    for row in rows {
        let can_decide = is_approver(&state, &actor, row.connection_id).await?;
        if requester == Some(row.requester) || can_decide {
            let visibility = if can_decide {
                RequestVisibility::Approver
            } else {
                RequestVisibility::Requester
            };
            visible.push(request_data(row, visibility, requester)?);
        }
    }
    Ok(Json(RequestPage {
        items: visible,
        next_cursor: None,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/connections/requests/{id}/approve",
    operation_id = "connections.request_approve",
    tag = "connections",
    summary = "Approve an access request and create its grant",
    params(("id" = Uuid, Path, description = "Request id")),
    request_body = ApprovalInput,
    responses((status = 200, body = AccessRequest))
)]
pub(crate) async fn approve_request(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(input): Json<ApprovalInput>,
) -> Result<Json<AccessRequest>> {
    actor.require("connections:read")?;
    let request = find_request(&state, id).await?;
    if request.status != "pending" {
        return Err(request_decided());
    }
    if !is_approver(&state, &actor, request.connection_id).await? {
        return Err(Error::Forbidden {
            permission: "connections:approve".to_owned(),
        });
    }
    let decider = require_person(&actor)?;
    let level = input.level.unwrap_or(access_level(&request.level)?);
    let grant_id = Uuid::now_v7();
    let mut transaction = state.db()?.pool().begin().await?;
    let updated_request: RequestRow = sqlx::query_as(
        "UPDATE omz.connections_requests SET status = 'approved', decided_by = $2, \
         decided_at = now(), level = $3 WHERE id = $1 AND status = 'pending' \
         RETURNING id, requester, connection_id, \
         (SELECT slug FROM omz.connections WHERE id = connection_id) AS connection_slug, \
         level, reason, status, decided_by, created_at, decided_at",
    )
    .bind(id)
    .bind(decider)
    .bind(level.as_str())
    .fetch_one(&mut *transaction)
    .await?;
    sqlx::query(
        "INSERT INTO omz.connections_grants \
         (id, connection_id, target_kind, target_id, level, expires_at, created_by) \
         VALUES ($1, $2, 'person', $3, $4, $5, $6)",
    )
    .bind(grant_id)
    .bind(request.connection_id)
    .bind(request.requester)
    .bind(level.as_str())
    .bind(input.expires_at)
    .bind(decider)
    .execute(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.request.approve",
        &format!("request:{id}"),
        &json!({"level": level, "expires_at": input.expires_at, "grant_id": grant_id}),
    )
    .await?;
    transaction.commit().await?;
    notices::decided(&state, &updated_request, decider).await;
    Ok(Json(request_data(
        updated_request,
        RequestVisibility::Approver,
        Some(decider),
    )?))
}

#[utoipa::path(
    post,
    path = "/api/v1/connections/requests/{id}/deny",
    operation_id = "connections.request_deny",
    tag = "connections",
    summary = "Deny an access request",
    params(("id" = Uuid, Path, description = "Request id")),
    responses((status = 200, body = AccessRequest))
)]
pub(crate) async fn deny_request(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<Json<AccessRequest>> {
    actor.require("connections:read")?;
    let request = find_request(&state, id).await?;
    if request.status != "pending" {
        return Err(request_decided());
    }
    if !is_approver(&state, &actor, request.connection_id).await? {
        return Err(Error::Forbidden {
            permission: "connections:approve".to_owned(),
        });
    }
    let decider = require_person(&actor)?;
    let mut transaction = state.db()?.pool().begin().await?;
    let updated_request: RequestRow = sqlx::query_as(
        "UPDATE omz.connections_requests SET status = 'denied', decided_by = $2, decided_at = now() \
         WHERE id = $1 AND status = 'pending' \
         RETURNING id, requester, connection_id, \
         (SELECT slug FROM omz.connections WHERE id = connection_id) AS connection_slug, \
         level, reason, status, decided_by, created_at, decided_at",
    )
    .bind(id)
    .bind(decider)
    .fetch_one(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.request.deny",
        &format!("request:{id}"),
        &json!({"requester": request.requester, "connection": request.connection_slug}),
    )
    .await?;
    transaction.commit().await?;
    notices::decided(&state, &updated_request, decider).await;
    Ok(Json(request_data(
        updated_request,
        RequestVisibility::Approver,
        Some(decider),
    )?))
}

#[utoipa::path(
    delete,
    path = "/api/v1/connections/requests/{id}",
    operation_id = "connections.request_withdraw",
    tag = "connections",
    summary = "Withdraw your own pending access request",
    description = "Only the person who asked, and only while the request is pending: a decided request answers 409 request_already_decided. Anyone else gets 404.",
    params(("id" = Uuid, Path, description = "Request id")),
    responses((status = 204, description = "Withdrawn"))
)]
pub(crate) async fn withdraw_request(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require("connections:read")?;
    let requester = require_person(&actor)?;
    let request = find_request(&state, id).await?;
    if request.requester != requester {
        return Err(Error::NotFound {
            what: "access request",
        });
    }
    if request.status != "pending" {
        return Err(request_decided());
    }
    let mut transaction = state.db()?.pool().begin().await?;
    let gone = sqlx::query(
        "DELETE FROM omz.connections_requests WHERE id = $1 AND requester = $2 AND status = 'pending'",
    )
    .bind(id)
    .bind(requester)
    .execute(&mut *transaction)
    .await?;
    if gone.rows_affected() == 0 {
        return Err(request_decided());
    }
    audit::record(
        &mut *transaction,
        &actor,
        "connections.request.withdraw",
        &format!("request:{id}"),
        &json!({"connection": request.connection_slug, "level": request.level}),
    )
    .await?;
    transaction.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
pub(crate) struct GrantFilter {
    connection_slug: Option<String>,
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/grants",
    operation_id = "connections.grants_list",
    tag = "connections",
    summary = "List grants visible to the caller",
    params(("connection_slug" = Option<String>, Query, description = "Filter by service slug")),
    responses((status = 200, body = GrantPage))
)]
pub(crate) async fn list_grants(
    State(state): State<AppState>,
    actor: Actor,
    Query(filter): Query<GrantFilter>,
) -> Result<Json<GrantPage>> {
    actor.require("connections:read")?;
    let person = actor.person();
    let groups = match person {
        Some(id) => group_ids(&state, id).await?,
        None => Vec::new(),
    };
    let rows: Vec<GrantRow> = sqlx::query_as(
        "SELECT g.id, g.connection_id, c.slug AS connection_slug, g.target_kind, \
         g.target_id, g.level, g.expires_at, g.created_at, g.revoked_at \
         FROM omz.connections_grants g JOIN omz.connections c ON c.id = g.connection_id \
         WHERE ($1::text IS NULL OR c.slug = $1) ORDER BY g.created_at DESC LIMIT 500",
    )
    .bind(&filter.connection_slug)
    .fetch_all(state.db()?.pool())
    .await?;
    let mut visible = Vec::new();
    for row in rows {
        let can_decide = is_approver(&state, &actor, row.connection_id).await?;
        let belongs = match target_kind(&row.target_kind)? {
            TargetKind::Person => person == Some(row.target_id),
            TargetKind::Group => groups.contains(&row.target_id),
        };
        if can_decide || belongs {
            visible.push(grant_data(
                row,
                if can_decide {
                    GrantVisibility::Approver
                } else {
                    GrantVisibility::Owner
                },
            )?);
        }
    }
    Ok(Json(GrantPage {
        items: visible,
        next_cursor: None,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/connections/grants",
    operation_id = "connections.grant_create",
    tag = "connections",
    summary = "Grant access directly to a person or group",
    request_body = GrantInput,
    responses((status = 201, body = AccessGrant))
)]
pub(crate) async fn create_grant(
    State(state): State<AppState>,
    actor: Actor,
    Json(input): Json<GrantInput>,
) -> Result<(StatusCode, Json<AccessGrant>)> {
    actor.require("connections:read")?;
    let connection = find_connection(&state, &input.connection_slug).await?;
    if !is_approver(&state, &actor, connection.id).await? {
        return Err(Error::Forbidden {
            permission: "connections:approve".to_owned(),
        });
    }
    let creator = require_person(&actor)?;
    let id = Uuid::now_v7();
    let mut transaction = state.db()?.pool().begin().await?;
    sqlx::query(
        "INSERT INTO omz.connections_grants \
         (id, connection_id, target_kind, target_id, level, expires_at, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(connection.id)
    .bind(input.target_kind.as_str())
    .bind(input.target_id)
    .bind(input.level.as_str())
    .bind(input.expires_at)
    .bind(creator)
    .execute(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.grant.create",
        &format!("grant:{id}"),
        &json!({"connection": connection.slug, "target_kind": input.target_kind, "target_id": input.target_id, "level": input.level, "expires_at": input.expires_at}),
    )
    .await?;
    transaction.commit().await?;
    let row = find_grant(&state, id).await?;
    Ok((
        StatusCode::CREATED,
        Json(grant_data(row, GrantVisibility::Approver)?),
    ))
}

#[utoipa::path(
    delete,
    path = "/api/v1/connections/grants/{id}",
    operation_id = "connections.grant_revoke",
    tag = "connections",
    summary = "Revoke an access grant",
    params(("id" = Uuid, Path, description = "Grant id")),
    responses((status = 204, description = "Revoked"))
)]
pub(crate) async fn revoke_grant(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.require("connections:read")?;
    let grant = find_grant(&state, id).await?;
    if !is_approver(&state, &actor, grant.connection_id).await? {
        return Err(Error::Forbidden {
            permission: "connections:approve".to_owned(),
        });
    }
    let mut transaction = state.db()?.pool().begin().await?;
    sqlx::query(
        "UPDATE omz.connections_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
    )
    .bind(id)
    .execute(&mut *transaction)
    .await?;
    audit::record(
        &mut *transaction,
        &actor,
        "connections.grant.revoke",
        &format!("grant:{id}"),
        &json!({"connection": grant.connection_slug, "target_id": grant.target_id}),
    )
    .await?;
    transaction.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/my-access",
    operation_id = "connections.my_access",
    tag = "connections",
    summary = "List the caller's active service grants",
    responses((status = 200, body = MyAccessPage))
)]
pub(crate) async fn my_access(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<MyAccessPage>> {
    actor.require("connections:read")?;
    let person = require_person(&actor)?;
    let groups = group_ids(&state, person).await?;
    let rows: Vec<MyAccessRow> = sqlx::query_as(
        "SELECT c.id AS connection_id, c.slug AS connection_slug, c.name AS connection_name, \
         g.level, g.expires_at FROM omz.connections_grants g \
         JOIN omz.connections c ON c.id = g.connection_id \
         WHERE g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now()) \
         AND ((g.target_kind = 'person' AND g.target_id = $1) \
           OR (g.target_kind = 'group' AND g.target_id = ANY($2))) \
         ORDER BY c.name, g.level",
    )
    .bind(person)
    .bind(groups)
    .fetch_all(state.db()?.pool())
    .await?;
    let mut access = Vec::new();
    for row in rows {
        let level = access_level(&row.level)?;
        if let Some(existing) = access
            .iter_mut()
            .find(|entry: &&mut MyAccess| entry.connection_id == row.connection_id)
        {
            if level == AccessLevel::Write {
                existing.level = level;
                existing.expires_at = row.expires_at;
            }
        } else {
            access.push(MyAccess {
                connection_id: row.connection_id,
                connection_slug: row.connection_slug,
                connection_name: row.connection_name,
                level,
                expires_at: row.expires_at,
            });
        }
    }
    Ok(Json(MyAccessPage {
        items: access,
        next_cursor: None,
    }))
}

#[derive(Debug, FromRow)]
struct MyAccessRow {
    connection_id: Uuid,
    connection_slug: String,
    connection_name: String,
    level: String,
    expires_at: Option<DateTime<Utc>>,
}

#[utoipa::path(
    get,
    path = "/api/v1/connections/call-log",
    operation_id = "connections.call_log",
    tag = "connections",
    summary = "Read recent proxy calls",
    responses((status = 200, body = CallPage))
)]
pub(crate) async fn call_log(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<CallPage>> {
    actor.require("connections:admin")?;
    let rows: Vec<CallRow> = sqlx::query_as(
        "SELECT actor_id, connection_slug, method, path, status, duration_ms, created_at \
         FROM omz.connections_calls ORDER BY created_at DESC LIMIT 500",
    )
    .fetch_all(state.db()?.pool())
    .await?;
    let entries = rows
        .into_iter()
        .map(|row| {
            let status = match u16::try_from(row.status) {
                Ok(status) => status,
                Err(source) => {
                    tracing::error!(error = ?source, "invalid connection call status");
                    return Err(invalid_status());
                }
            };
            Ok(CallEntry {
                actor_id: row.actor_id,
                connection_slug: row.connection_slug,
                method: row.method,
                path: row.path,
                status,
                duration_ms: row.duration_ms,
                created_at: row.created_at,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Json(CallPage {
        items: entries,
        next_cursor: None,
    }))
}

async fn find_connection(state: &AppState, slug: &str) -> Result<ConnectionRow> {
    sqlx::query_as::<_, ConnectionRow>(
        "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext \
         FROM omz.connections WHERE slug = $1",
    )
    .bind(slug)
    .fetch_optional(state.db()?.pool())
    .await?
    .ok_or(Error::NotFound { what: "connection" })
}

async fn summary(state: &AppState, actor: &Actor, row: ConnectionRow) -> Result<ConnectionSummary> {
    Ok(ConnectionSummary {
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description,
        base_url: row.base_url,
        auth_kind: auth_kind(&row.auth_kind)?,
        auth_parameter: row.auth_parameter,
        secret_set: row.secret_ciphertext.is_some(),
        my_access: effective_level(state, actor, row.id).await?,
    })
}

async fn find_request(state: &AppState, id: Uuid) -> Result<RequestRow> {
    sqlx::query_as(
        "SELECT r.id, r.requester, r.connection_id, c.slug AS connection_slug, \
         r.level, r.reason, r.status, r.decided_by, r.created_at, r.decided_at \
         FROM omz.connections_requests r JOIN omz.connections c ON c.id = r.connection_id \
         WHERE r.id = $1",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?
    .ok_or(Error::NotFound {
        what: "access request",
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestVisibility {
    Requester,
    Approver,
}

fn request_data(
    row: RequestRow,
    visibility: RequestVisibility,
    caller: Option<Uuid>,
) -> Result<AccessRequest> {
    let can_withdraw = caller == Some(row.requester) && row.status == "pending";
    Ok(AccessRequest {
        can_withdraw,
        id: row.id,
        requester: row.requester,
        connection_id: row.connection_id,
        connection_slug: row.connection_slug,
        level: access_level(&row.level)?,
        reason: row.reason,
        status: row.status,
        decided_by: row.decided_by,
        created_at: row.created_at,
        decided_at: row.decided_at,
        can_decide: visibility == RequestVisibility::Approver,
    })
}

async fn find_grant(state: &AppState, id: Uuid) -> Result<GrantRow> {
    sqlx::query_as(
        "SELECT g.id, g.connection_id, c.slug AS connection_slug, g.target_kind, \
         g.target_id, g.level, g.expires_at, g.created_at, g.revoked_at \
         FROM omz.connections_grants g JOIN omz.connections c ON c.id = g.connection_id \
         WHERE g.id = $1",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?
    .ok_or(Error::NotFound {
        what: "access grant",
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrantVisibility {
    Owner,
    Approver,
}

fn grant_data(row: GrantRow, visibility: GrantVisibility) -> Result<AccessGrant> {
    Ok(AccessGrant {
        id: row.id,
        connection_id: row.connection_id,
        connection_slug: row.connection_slug,
        target_kind: target_kind(&row.target_kind)?,
        target_id: row.target_id,
        level: access_level(&row.level)?,
        expires_at: row.expires_at,
        created_at: row.created_at,
        revoked_at: row.revoked_at,
        can_revoke: visibility == GrantVisibility::Approver,
    })
}

fn auth_kind(kind: &str) -> Result<AuthKind> {
    match kind {
        "bearer" => Ok(AuthKind::Bearer),
        "header" => Ok(AuthKind::Header),
        "basic" => Ok(AuthKind::Basic),
        "query" => Ok(AuthKind::Query),
        "none" => Ok(AuthKind::None),
        _ => Err(invalid_database_value("authentication kind")),
    }
}

fn access_level(level: &str) -> Result<AccessLevel> {
    match level {
        "read" => Ok(AccessLevel::Read),
        "write" => Ok(AccessLevel::Write),
        _ => Err(invalid_database_value("access level")),
    }
}

fn target_kind(kind: &str) -> Result<TargetKind> {
    match kind {
        "person" => Ok(TargetKind::Person),
        "group" => Ok(TargetKind::Group),
        _ => Err(invalid_database_value("grant target")),
    }
}

async fn insert_approver(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    connection_id: Uuid,
    kind: TargetKind,
    target_id: Uuid,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.connections_approvers (connection_id, target_kind, target_id) \
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(connection_id)
    .bind(kind.as_str())
    .bind(target_id)
    .execute(&mut **transaction)
    .await?;
    Ok(())
}
