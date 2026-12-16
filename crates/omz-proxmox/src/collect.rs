//! The reads each poll makes of a host: every 5 seconds the resources, the cluster status and each online
//! node's status; every minute HA, ZFS, network rates and backups; every 15 minutes SMART and updates.

use std::collections::BTreeMap;

use futures_util::future::join_all;
use serde_json::{Map, Value};
use tracing::debug;

use crate::ProxmoxError;
use crate::pve::{
    Conn, DiskEntry, HaEntry, Member, NodeStatus, PATIENT, PoolEntry, QUICK, Resource, SLOW,
    TaskEntry, lenient,
};

#[derive(Debug, Clone)]
pub(crate) struct Fast {
    pub(crate) resources: Vec<Resource>,
    pub(crate) members: Vec<Member>,
    pub(crate) statuses: BTreeMap<String, NodeStatus>,
}

/// Each part is left out when its read failed, so what was known stays.
#[derive(Debug, Clone, Default)]
pub(crate) struct Slow {
    pub(crate) ha: Option<Vec<HaEntry>>,
    pub(crate) pools: BTreeMap<String, Vec<PoolEntry>>,
    pub(crate) net: BTreeMap<String, (Option<f64>, Option<f64>)>,
    pub(crate) backups: Option<Vec<TaskEntry>>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Slower {
    pub(crate) disks: BTreeMap<String, Vec<DiskEntry>>,
    pub(crate) updates: BTreeMap<String, u32>,
}

fn online(resources: &[Resource]) -> Vec<String> {
    resources
        .iter()
        .filter(|res| res.kind == "node" && res.status.as_deref() == Some("online"))
        .filter_map(|res| res.node.clone())
        .collect()
}

fn kept<T>(what: &str, node: &str, read: Result<T, ProxmoxError>) -> Option<T> {
    match read {
        Ok(value) => Some(value),
        Err(error) => {
            debug!(error = %error.chain(), what, node, "Proxmox read skipped");
            None
        }
    }
}

pub(crate) async fn fast(conn: &Conn) -> Result<Fast, ProxmoxError> {
    let (resources, members) = tokio::try_join!(
        conn.get::<Vec<Resource>>(&["cluster", "resources"], &[], QUICK),
        conn.get::<Vec<Member>>(&["cluster", "status"], &[], QUICK),
    )?;
    let names = online(&resources);
    let reads = names.iter().map(|name| async move {
        let read = conn
            .get::<NodeStatus>(&["nodes", name, "status"], &[], QUICK)
            .await;
        kept("status", name, read).map(|status| (name.clone(), status))
    });
    let statuses = join_all(reads).await.into_iter().flatten().collect();
    Ok(Fast {
        resources,
        members,
        statuses,
    })
}

/// The newest complete minute of a node's network rates in its hour RRD.
pub(crate) fn last_rates(points: &[Map<String, Value>]) -> (Option<f64>, Option<f64>) {
    points
        .iter()
        .rev()
        .find(|point| point.contains_key("netin"))
        .map_or((None, None), |point| {
            (
                point.get("netin").and_then(lenient::float),
                point.get("netout").and_then(lenient::float),
            )
        })
}

pub(crate) async fn slow(conn: &Conn, nodes: &[String]) -> Slow {
    let ha = kept(
        "ha",
        "",
        conn.get::<Vec<HaEntry>>(&["cluster", "ha", "status", "current"], &[], PATIENT)
            .await,
    );
    let per_node = nodes.iter().map(|name| async move {
        let rrd = [
            ("timeframe", "hour".to_owned()),
            ("cf", "AVERAGE".to_owned()),
        ];
        let backups = [
            ("typefilter", "vzdump".to_owned()),
            ("limit", "50".to_owned()),
        ];
        let zfs = ["nodes", name, "disks", "zfs"];
        let rrddata = ["nodes", name, "rrddata"];
        let tasks = ["nodes", name, "tasks"];
        let (pools, points, tasks) = tokio::join!(
            conn.get::<Vec<PoolEntry>>(&zfs, &[], PATIENT),
            conn.get::<Vec<Map<String, Value>>>(&rrddata, &rrd, PATIENT),
            conn.get::<Vec<TaskEntry>>(&tasks, &backups, PATIENT),
        );
        (
            name.clone(),
            kept("zfs", name, pools),
            kept("rrddata", name, points).map(|points| last_rates(&points)),
            kept("tasks", name, tasks),
        )
    });
    let mut slow = Slow {
        ha,
        ..Slow::default()
    };
    let mut backups = Vec::new();
    let mut every_node = true;
    for (name, pools, rates, tasks) in join_all(per_node).await {
        if let Some(rates) = rates {
            slow.net.insert(name.clone(), rates);
        }
        if let Some(pools) = pools {
            slow.pools.insert(name, pools);
        }
        match tasks {
            Some(tasks) => backups.extend(tasks),
            None => every_node = false,
        }
    }
    slow.backups = every_node.then_some(backups);
    slow
}

pub(crate) async fn slower(conn: &Conn, nodes: &[String]) -> Slower {
    let per_node = nodes.iter().map(|name| async move {
        let list = ["nodes", name, "disks", "list"];
        let apt = ["nodes", name, "apt", "update"];
        let (disks, updates) = tokio::join!(
            conn.get::<Vec<DiskEntry>>(&list, &[], SLOW),
            conn.get::<Option<Vec<Value>>>(&apt, &[], PATIENT),
        );
        (
            name.clone(),
            kept("disks", name, disks),
            kept("apt", name, updates)
                .map(|list| u32::try_from(list.unwrap_or_default().len()).unwrap_or(u32::MAX)),
        )
    });
    let mut slower = Slower::default();
    for (name, disks, updates) in join_all(per_node).await {
        if let Some(disks) = disks {
            slower.disks.insert(name.clone(), disks);
        }
        if let Some(updates) = updates {
            slower.updates.insert(name, updates);
        }
    }
    slower
}
