//! The `proxmox.*` routes: the live view, its event stream, and the `OpenAPI` document of every operation.

use std::result::Result as StdResult;

use axum::extract::{Path, Query, State};
use axum::response::sse::{Event as Frame, KeepAlive, Sse};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream, StreamExt};
use omz_core::{Actor, AppState, Error, Result};
use tokio::sync::broadcast::error::RecvError;
use utoipa::OpenApi;

use crate::live::{Event, Live, live};
use crate::model::{
    Alert, AlertCleared, AlertKind, ClusterSummary, Consolidation, Disk, EnrollCode, EnrollRequest,
    Enrolled, Guest, GuestParams, GuestType, HaItem, History, Host, HostAdd, HostStatus, HostTest,
    Lines, Node, NodeCert, NodeDetail, NodeStatus, Overview, Pool, Series, Settings, Severity,
    Storage, Task, Thresholds, Timeframe, Totals,
};
use crate::{admin, logs};

pub(crate) const READ: &str = "proxmox:read";
pub(crate) const ADMIN: &str = "proxmox:admin";

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/proxmox/overview", get(overview))
        .route("/api/v1/proxmox/events", get(events))
        .route("/api/v1/proxmox/nodes/{id}", get(node_get))
        .route("/api/v1/proxmox/guests", get(guest_list))
        .route("/api/v1/proxmox/storage", get(storage_list))
        .route("/api/v1/proxmox/alerts", get(alert_list))
        .route("/api/v1/proxmox/history", get(logs::history))
        .route("/api/v1/proxmox/tasks", get(logs::task_list))
        .route(
            "/api/v1/proxmox/tasks/{node}/{upid}/log",
            get(logs::task_log),
        )
        .route("/api/v1/proxmox/journal", get(logs::journal))
        .route(
            "/api/v1/proxmox/settings",
            get(admin::settings_get).put(admin::settings_put),
        )
        .route(
            "/api/v1/proxmox/hosts",
            get(admin::host_list).post(admin::host_add),
        )
        .route("/api/v1/proxmox/hosts/{id}", delete(admin::host_remove))
        .route("/api/v1/proxmox/hosts/{id}/test", post(admin::host_test))
        .route("/api/v1/proxmox/enroll-codes", post(admin::enroll_code))
        .route("/api/v1/proxmox/enroll.sh", get(admin::enroll_script))
        .route("/api/v1/proxmox/enroll", post(admin::enroll))
        .with_state(state)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        overview, events, node_get, guest_list, storage_list, alert_list,
        logs::history, logs::task_list, logs::task_log, logs::journal,
        admin::settings_get, admin::settings_put, admin::host_list, admin::host_add, admin::host_remove,
        admin::host_test, admin::enroll_code, admin::enroll_script, admin::enroll
    ),
    components(schemas(
        Overview, ClusterSummary, Totals, Node, NodeStatus, NodeDetail, Guest, GuestType, Storage, Disk,
        Pool, HaItem, Alert, AlertKind, Severity, AlertCleared, History, Series, Timeframe,
        Consolidation, Task, Lines, Settings, Thresholds, Host, HostStatus, HostAdd, HostTest,
        EnrollCode, EnrollRequest, NodeCert, Enrolled
    )),
    tags((name = "proxmox", description = "Proxmox VE monitoring through each host's own API"))
)]
pub(crate) struct ApiDoc;

pub(crate) fn not_found(what: &'static str) -> Error {
    Error::NotFound { what }
}

#[utoipa::path(get, path = "/api/v1/proxmox/overview", operation_id = "proxmox.overview", tag = "proxmox",
    summary = "Every cluster, node and open alert at a glance",
    description = "Clusters with quorum and online counts, every node with its CPU, memory, load, network, \
versions and pending updates, totals over all nodes and storage, and the open alerts. Comes from memory: \
the daemon polls each host every `poll_s` seconds. Needs proxmox:read.",
    responses((status = 200, description = "The overview", body = Overview)))]
pub(crate) async fn overview(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Overview>> {
    actor.require(READ)?;
    Ok(Json(live(&state).overview()))
}

fn frame(shared: &Live, event: Event) -> StdResult<Frame, axum::Error> {
    match event {
        Event::Snapshot => Frame::default()
            .event("snapshot")
            .json_data(shared.overview()),
        Event::Node(node) => Frame::default().event("node").json_data(node),
        Event::Guest(guest) => Frame::default().event("guest").json_data(guest),
        Event::Alert(alert) => Frame::default().event("alert").json_data(alert),
        Event::Cleared(id) => Frame::default()
            .event("alert_cleared")
            .json_data(AlertCleared { id }),
    }
}

#[utoipa::path(get, path = "/api/v1/proxmox/events", operation_id = "proxmox.events", tag = "proxmox",
    summary = "Stream live Proxmox changes as server-sent events",
    description = "Server-sent events: `snapshot` (an overview) first and whenever hosts, nodes or guests come or go, \
then `node` (a node) and `guest` (a guest) after each poll that changed them, `alert` when one opens and \
`alert_cleared` ({id}) when one clears. A stream that falls behind gets a fresh `snapshot`. Needs proxmox:read.",
    responses((status = 200, content_type = "text/event-stream", description = "The events", body = Overview)))]
pub(crate) async fn events(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Sse<impl Stream<Item = StdResult<Frame, axum::Error>>>> {
    actor.require(READ)?;
    let shared = live(&state);
    let receiver = shared.subscribe();
    let first = frame(&shared, Event::Snapshot);
    let rest = stream::unfold((receiver, shared), |(mut receiver, shared)| async move {
        let event = match receiver.recv().await {
            Ok(event) => event,
            Err(RecvError::Lagged(_)) => Event::Snapshot,
            Err(RecvError::Closed) => return None,
        };
        Some((frame(&shared, event), (receiver, shared)))
    });
    Ok(Sse::new(stream::once(async move { first }).chain(rest)).keep_alive(KeepAlive::default()))
}

#[utoipa::path(get, path = "/api/v1/proxmox/nodes/{id}", operation_id = "proxmox.node_get", tag = "proxmox",
    summary = "One node with its guests, storage, disks, ZFS pools and HA state",
    description = "The node as in the overview, plus the guests on it, its storage, its disks with SMART health \
and wear-out, its ZFS pools and the cluster's HA lines about it. Disks refresh every 15 minutes, pools and HA \
every minute. The id is `<cluster>/<node>`; percent-encode the slash. Needs proxmox:read.",
    params(("id" = String, Path, description = "Node id, `<cluster>/<node>`")),
    responses((status = 200, description = "The node", body = NodeDetail)))]
pub(crate) async fn node_get(
    State(state): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<NodeDetail>> {
    actor.require(READ)?;
    live(&state)
        .node_detail(&id)
        .map(Json)
        .ok_or_else(|| not_found("node"))
}

fn matches_query(guest: &Guest, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    query.is_empty()
        || guest.name.to_lowercase().contains(&query)
        || guest.vmid.to_string() == query
        || guest.tags.iter().any(|tag| tag.to_lowercase() == query)
}

/// The guests that pass every filter given.
pub(crate) fn filter_guests(guests: Vec<Guest>, params: &GuestParams) -> Vec<Guest> {
    guests
        .into_iter()
        .filter(|g| params.node.as_ref().is_none_or(|node| g.node == *node))
        .filter(|g| params.kind.is_none_or(|kind| g.kind == kind))
        .filter(|g| {
            params
                .status
                .as_ref()
                .is_none_or(|status| g.status == *status)
        })
        .filter(|g| params.q.as_deref().is_none_or(|q| matches_query(g, q)))
        .collect()
}

#[utoipa::path(get, path = "/api/v1/proxmox/guests", operation_id = "proxmox.guest_list", tag = "proxmox",
    summary = "List virtual machines and containers",
    description = "Every VM and container on every enrolled host with status, CPU, memory, disk, network rates, \
uptime and tags; templates are left out. Filter by node id, type (qemu or lxc), status, and `q`, which matches \
part of the name, the vmid or a tag. Needs proxmox:read.",
    params(GuestParams),
    responses((status = 200, description = "The guests", body = [Guest])))]
pub(crate) async fn guest_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<GuestParams>,
) -> Result<Json<Vec<Guest>>> {
    actor.require(READ)?;
    Ok(Json(filter_guests(live(&state).guests(), &params)))
}

#[utoipa::path(get, path = "/api/v1/proxmox/storage", operation_id = "proxmox.storage_list", tag = "proxmox",
    summary = "List storage on every node",
    description = "Every storage each node sees, with its type, whether it is shared, used and total bytes and \
what it holds. Shared storage shows once per node. Use the id with `proxmox.history` as `storage:<id>`. \
Needs proxmox:read.",
    responses((status = 200, description = "The storage", body = [Storage])))]
pub(crate) async fn storage_list(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Vec<Storage>>> {
    actor.require(READ)?;
    Ok(Json(live(&state).storage()))
}

#[utoipa::path(get, path = "/api/v1/proxmox/alerts", operation_id = "proxmox.alert_list", tag = "proxmox",
    summary = "List open alerts",
    description = "Alerts open now, critical first: offline nodes, hosts that do not answer, lost quorum, CPU, \
memory or storage over their thresholds for the sustain window, failing disks, degraded ZFS pools and failed \
backups. Each clears by itself when the condition is over. Needs proxmox:read.",
    responses((status = 200, description = "The alerts", body = [Alert])))]
pub(crate) async fn alert_list(
    State(state): State<AppState>,
    actor: Actor,
) -> Result<Json<Vec<Alert>>> {
    actor.require(READ)?;
    Ok(Json(live(&state).alerts()))
}
