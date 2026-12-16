//! Reads passed through to the hosts when asked: history from their RRD, tasks, task logs and the journal.

use std::cmp::Reverse;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use chrono::DateTime;
use futures_util::future::join_all;
use omz_core::{Actor, AppState, Error, Result};
use serde_json::{Map, Value};
use tracing::debug;
use uuid::Uuid;

use crate::ProxmoxError;
use crate::api::{READ, not_found};
use crate::history::{Cache, Of, history as history_of};
use crate::live::{HostLive, live};
use crate::model::{History, HistoryParams, JournalParams, Lines, Task, TaskParams, Timeframe};
use crate::pve::{ClusterLogEntry, Conn, LogLine, PATIENT, TaskEntry};
use crate::{hosts, store};

async fn conn_of(state: &AppState, host: Uuid) -> Result<Arc<Conn>> {
    let pool = state.db()?.pool();
    let row = store::host(pool, host)
        .await?
        .ok_or_else(|| not_found("Proxmox host"))?;
    Ok(hosts::conn(&live(state), pool, &row).await?)
}

fn bad(code: &'static str, message: &str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}

/// The node name of node id `id`, and its host.
fn node_of(state: &AppState, id: &str) -> Result<(Uuid, String)> {
    live(state)
        .find_node(id)
        .ok_or_else(|| ProxmoxError::Unknown {
            what: format!("node {id}"),
        })
        .map_err(Error::from)
}

#[utoipa::path(get, path = "/api/v1/proxmox/history", operation_id = "proxmox.history", tag = "proxmox",
    summary = "History of a node, guest or storage from the host's own RRD",
    description = "Points from Proxmox's round-robin database for `node:<id>`, `guest:<id>` or `storage:<id>` over \
the last hour, day, week, month or year, averaged or the maximum per step. Nodes have cpu, memory, network, load \
and iowait; guests cpu, memory, network and disk IO; storage used and total. Null marks a gap. Answers are kept \
30 seconds for an hour up to 10 minutes for a year. Needs proxmox:read.",
    params(HistoryParams),
    responses((status = 200, description = "The history", body = History)))]
pub(crate) async fn history(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<HistoryParams>,
) -> Result<Json<History>> {
    actor.require(READ)?;
    let (of, id) = Of::parse(&params.target).ok_or_else(|| {
        bad(
            "invalid_target",
            "target is node:<id>, guest:<id> or storage:<id>",
        )
    })?;
    let timeframe = params.timeframe.unwrap_or(Timeframe::Hour);
    let cf = params.cf.unwrap_or_default();
    let cache = state.extension(Cache::default);
    let key = (params.target.clone(), timeframe, cf);
    if let Some(kept) = cache.get(&key) {
        return Ok(Json(History::clone(&kept)));
    }
    let shared = live(&state);
    let unknown = || ProxmoxError::Unknown {
        what: params.target.clone(),
    };
    let (host, path): (Uuid, Vec<String>) = match of {
        Of::Node => {
            let (host, node) = shared.find_node(id).ok_or_else(unknown)?;
            (host, vec!["nodes".into(), node, "rrddata".into()])
        }
        Of::Guest => {
            let (host, node, kind, vmid) = shared.find_guest(id).ok_or_else(unknown)?;
            let parts = [kind.as_str().to_owned(), vmid.to_string(), "rrddata".into()];
            (host, [vec!["nodes".into(), node], parts.to_vec()].concat())
        }
        Of::Storage => {
            let (host, node, storage) = shared.find_storage(id).ok_or_else(unknown)?;
            let parts = vec![
                "nodes".into(),
                node,
                "storage".into(),
                storage,
                "rrddata".into(),
            ];
            (host, parts)
        }
    };
    let conn = conn_of(&state, host).await?;
    let segments: Vec<&str> = path.iter().map(String::as_str).collect();
    let query = [
        ("timeframe", timeframe.as_str().to_owned()),
        ("cf", cf.as_str().to_owned()),
    ];
    let points: Vec<Map<String, Value>> = conn
        .get(&segments, &query, PATIENT)
        .await
        .map_err(Error::from)?;
    let made = Arc::new(history_of(&params.target, of, timeframe, &points));
    cache.put(key, Arc::clone(&made));
    Ok(Json(History::clone(&made)))
}

/// A task as the API shows it, on node id `<host>/<node>`.
pub(crate) fn task_view(host: &str, entry: TaskEntry) -> Task {
    let (status, ok) = match entry.status {
        None => ("running".to_owned(), true),
        Some(status) => {
            let ok = status == "OK" || status.starts_with("WARNINGS");
            (status, ok)
        }
    };
    Task {
        node: format!("{host}/{}", entry.node),
        upid: entry.upid,
        kind: entry.kind,
        id: entry.id,
        user: entry.user,
        status,
        ok,
        starttime: entry.starttime,
        endtime: entry.endtime,
    }
}

async fn cluster_tasks(state: &AppState, host: &HostLive) -> Vec<Task> {
    let read = match conn_of(state, host.id).await {
        Ok(conn) => conn
            .get::<Vec<TaskEntry>>(&["cluster", "tasks"], &[], PATIENT)
            .await
            .map_err(Error::from),
        Err(error) => Err(error),
    };
    match read {
        Ok(entries) => entries
            .into_iter()
            .map(|entry| task_view(&host.name, entry))
            .collect(),
        Err(error) => {
            debug!(%error, host = %host.name, "cluster tasks left out");
            Vec::new()
        }
    }
}

#[utoipa::path(get, path = "/api/v1/proxmox/tasks", operation_id = "proxmox.task_list", tag = "proxmox",
    summary = "Recent Proxmox tasks: backups, migrations, starts and the rest",
    description = "Tasks newest first. With `node` (a node id), that node's task history; without it, the recent \
tasks of every enrolled cluster. `errors=true` keeps only failed ones. `ok` is false for a task that failed; \
running tasks have status `running`. Read a task's output with `proxmox.task_log`. Needs proxmox:read.",
    params(TaskParams),
    responses((status = 200, description = "The tasks", body = [Task])))]
pub(crate) async fn task_list(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<TaskParams>,
) -> Result<Json<Vec<Task>>> {
    actor.require(READ)?;
    let limit = params.limit.unwrap_or(50).clamp(1, 500);
    let errors = params.errors.unwrap_or(false);
    let mut tasks = if let Some(node_id) = &params.node {
        let (host, node) = node_of(&state, node_id)?;
        let name = live(&state).host(host).map_or_default(|h| h.name);
        let mut query = vec![("limit", limit.to_string())];
        if errors {
            query.push(("errors", "1".to_owned()));
        }
        let conn = conn_of(&state, host).await?;
        let entries: Vec<TaskEntry> = conn
            .get(&["nodes", &node, "tasks"], &query, PATIENT)
            .await
            .map_err(Error::from)?;
        entries
            .into_iter()
            .map(|entry| task_view(&name, entry))
            .collect()
    } else {
        let hosts: Vec<HostLive> = live(&state)
            .reach()
            .keys()
            .filter_map(|id| live(&state).host(*id))
            .collect();
        join_all(hosts.iter().map(|host| cluster_tasks(&state, host)))
            .await
            .into_iter()
            .flatten()
            .collect::<Vec<Task>>()
    };
    if errors {
        tasks.retain(|task| !task.ok);
    }
    tasks.sort_by_key(|task| Reverse(task.starttime));
    tasks.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
    Ok(Json(tasks))
}

#[utoipa::path(get, path = "/api/v1/proxmox/tasks/{node}/{upid}/log", operation_id = "proxmox.task_log", tag = "proxmox",
    summary = "The output of one Proxmox task",
    description = "Every line a task wrote, such as a backup's progress and its error, up to 5000 lines. `node` is \
the task's node id and `upid` its UPID from `proxmox.task_list`; percent-encode both in the path. \
Needs proxmox:read.",
    params(
        ("node" = String, Path, description = "Node id, `<cluster>/<node>`"),
        ("upid" = String, Path, description = "The task's UPID")
    ),
    responses((status = 200, description = "The log", body = Lines)))]
pub(crate) async fn task_log(
    State(state): State<AppState>,
    actor: Actor,
    Path((node_id, upid)): Path<(String, String)>,
) -> Result<Json<Lines>> {
    actor.require(READ)?;
    let (host, node) = node_of(&state, &node_id)?;
    let conn = conn_of(&state, host).await?;
    let lines: Vec<LogLine> = conn
        .get(
            &["nodes", &node, "tasks", &upid, "log"],
            &[("limit", "5000".to_owned())],
            PATIENT,
        )
        .await
        .map_err(Error::from)?;
    Ok(Json(Lines {
        lines: lines.into_iter().map(|line| line.t).collect(),
    }))
}

/// The journal cursors Proxmox puts before the first line and after the last, `s=…;i=…;b=…;m=…;t=…;x=…`.
fn is_cursor(line: &str) -> bool {
    line.starts_with("s=") && [";i=", ";b=", ";t="].iter().all(|part| line.contains(part))
}

/// A cluster log entry as one line: time, node, tag and message.
pub(crate) fn log_line(entry: &ClusterLogEntry) -> String {
    let time = entry
        .time
        .and_then(|t| i64::try_from(t).ok())
        .and_then(|t| DateTime::from_timestamp(t, 0))
        .map_or_default(|t| t.format("%Y-%m-%dT%H:%M:%SZ").to_string());
    let tag = match entry.pid {
        Some(pid) if pid > 0 => format!("{}[{pid}]", entry.tag),
        _ => entry.tag.clone(),
    };
    format!("{time} {} {tag}: {}", entry.node, entry.msg)
}

async fn cluster_log(state: &AppState, host: Uuid, lines: u32) -> Vec<ClusterLogEntry> {
    let read = match conn_of(state, host).await {
        Ok(conn) => conn
            .get::<Vec<ClusterLogEntry>>(
                &["cluster", "log"],
                &[("max", lines.to_string())],
                PATIENT,
            )
            .await
            .map_err(Error::from),
        Err(error) => Err(error),
    };
    read.unwrap_or_else(|error| {
        debug!(%error, %host, "cluster log left out");
        Vec::new()
    })
}

#[utoipa::path(get, path = "/api/v1/proxmox/journal", operation_id = "proxmox.journal", tag = "proxmox",
    summary = "A node's system journal, or the cluster log",
    description = "With `node` (a node id), the last `lines` lines of that node's systemd journal, oldest first. \
Without it, the last `lines` entries of every enrolled cluster's log: logins, task starts and ends, HA and \
quorum events, one per line with UTC time and node. `lines` is 1 to 5000, default 200. Needs proxmox:read.",
    params(JournalParams),
    responses((status = 200, description = "The lines", body = Lines)))]
pub(crate) async fn journal(
    State(state): State<AppState>,
    actor: Actor,
    Query(params): Query<JournalParams>,
) -> Result<Json<Lines>> {
    actor.require(READ)?;
    let lines = params.lines.unwrap_or(200).clamp(1, 5000);
    if let Some(node_id) = &params.node {
        let (host, node) = node_of(&state, node_id)?;
        let conn = conn_of(&state, host).await?;
        let read: Option<Vec<String>> = conn
            .get(
                &["nodes", &node, "journal"],
                &[("lastentries", lines.to_string())],
                PATIENT,
            )
            .await
            .map_err(Error::from)?;
        return Ok(Json(Lines {
            lines: read
                .unwrap_or_default()
                .into_iter()
                .filter(|line| !is_cursor(line))
                .collect(),
        }));
    }
    let hosts: Vec<Uuid> = live(&state).reach().into_keys().collect();
    let mut entries: Vec<ClusterLogEntry> =
        join_all(hosts.iter().map(|id| cluster_log(&state, *id, lines)))
            .await
            .into_iter()
            .flatten()
            .collect();
    entries.sort_by_key(|entry| entry.time);
    let skip = entries
        .len()
        .saturating_sub(usize::try_from(lines).unwrap_or(usize::MAX));
    Ok(Json(Lines {
        lines: entries.iter().skip(skip).map(log_line).collect(),
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::{is_cursor, log_line, task_view};
    use crate::pve::{ClusterLogEntry, TaskEntry};

    fn tasks(fixture: &str) -> Vec<TaskEntry> {
        let doc: Value = serde_json::from_str(fixture).unwrap();
        serde_json::from_value(doc["data"].clone()).unwrap()
    }

    #[test]
    fn tasks_say_whether_they_went_well() {
        let views: Vec<_> = tasks(include_str!("../fixtures/cluster_tasks.json"))
            .into_iter()
            .map(|entry| task_view("omzlab", entry))
            .collect();
        let failed = views.iter().find(|t| t.status == "job errors").unwrap();
        assert!(!failed.ok);
        assert_eq!(failed.kind, "vzdump");
        assert!(failed.node.starts_with("omzlab/pve-"));
        assert!(views.iter().filter(|t| t.status == "OK").all(|t| t.ok));
        let running = TaskEntry {
            upid: "UPID:pve-1:0000A:0000B:6B22D22F:qmigrate:190:root@pam:".to_owned(),
            node: "pve-1".to_owned(),
            kind: "qmigrate".to_owned(),
            id: "190".to_owned(),
            user: "root@pam".to_owned(),
            status: None,
            starttime: Some(1),
            endtime: None,
        };
        let view = task_view("omzlab", running);
        assert_eq!((view.status.as_str(), view.ok), ("running", true));
        let warned = TaskEntry {
            status: Some("WARNINGS: 2".to_owned()),
            ..tasks(include_str!("../fixtures/node_tasks_vzdump.json")).remove(0)
        };
        assert!(task_view("omzlab", warned).ok);
    }

    #[test]
    fn journal_cursors_are_not_lines() {
        assert!(is_cursor(
            "s=de2012dd8c6e46aca87343f08bb5a7be;i=128a;b=df8b3f5b55a64350834e5cfb31336ba3;m=af35ab28;t=662c4a6c7cc34;x=2fff7a60a04adeed"
        ));
        assert!(!is_cursor(
            "Dec 16 18:45:56 pve-2 pmxcfs[18588]: [status] notice: received log"
        ));
        assert!(!is_cursor("s=1 is not a cursor"));
    }

    #[test]
    fn cluster_log_lines_carry_utc_time_node_and_tag() {
        let entry = ClusterLogEntry {
            time: Some(1_797_444_143),
            node: "pve-1".to_owned(),
            tag: "pvedaemon".to_owned(),
            pid: Some(1234),
            msg: "starting task UPID:pve-1:1:2:3:vzdump:102:root@pam:".to_owned(),
        };
        assert_eq!(
            log_line(&entry),
            "2026-12-16T18:02:23Z pve-1 pvedaemon[1234]: starting task UPID:pve-1:1:2:3:vzdump:102:root@pam:"
        );
        let bare = ClusterLogEntry {
            pid: Some(0),
            ..entry
        };
        assert!(log_line(&bare).contains(" pve-1 pvedaemon: "));
    }
}
