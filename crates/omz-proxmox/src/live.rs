//! What the daemon knows about every enrolled host now, held in memory and rebuilt by each poll,
//! and the stream of changes `proxmox.events` sends.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::mem;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use chrono::{DateTime, Duration, Utc};
use omz_core::AppState;
use tokio::sync::{Notify, broadcast};
use tracing::debug;
use uuid::Uuid;

use crate::alerts::{Alerts, Change, Found, Look, sustain};
use crate::collect::{Fast, Slow, Slower};
use crate::model::{
    Alert, AlertKind, ClusterSummary, Disk, Guest, GuestType, HaItem, Node, NodeDetail, NodeStatus,
    Overview, Pool, Severity, Storage, Thresholds, Totals,
};
use crate::pve::{Conn, NodeStatus as RawStatus, Resource, TaskEntry, lenient};
use crate::store::HostRow;

const BUFFER: usize = 1024;
/// Proxmox refreshes guest counters about every 10 seconds, so rates are taken over at least that long.
const RATE_WINDOW_S: f64 = 10.0;
/// Disks with this much rated life left, or less, alert.
const WEAROUT_LEFT: u32 = 10;

/// One change for the open streams.
#[derive(Debug, Clone)]
pub(crate) enum Event {
    /// Hosts, nodes or guests came or went: read everything again.
    Snapshot,
    Node(Box<Node>),
    Guest(Box<Guest>),
    Alert(Box<Alert>),
    Cleared(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Reach {
    Pending,
    Ok,
    Unreachable { code: &'static str, error: String },
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Counter {
    netin: u64,
    netout: u64,
    at: DateTime<Utc>,
    rate: (Option<f64>, Option<f64>),
}

/// Health extras read less often than the 5-second poll; `None` until first read.
#[derive(Debug, Clone, Default)]
pub(crate) struct Extras {
    pub(crate) disks: Option<BTreeMap<String, Vec<Disk>>>,
    pub(crate) pools: Option<BTreeMap<String, Vec<Pool>>>,
    pub(crate) ha: Vec<HaItem>,
    pub(crate) net: BTreeMap<String, (Option<f64>, Option<f64>)>,
    pub(crate) updates: BTreeMap<String, u32>,
    /// The latest backup task per node and guest, when it failed.
    pub(crate) failed_backups: Option<Vec<Found>>,
}

/// One enrolled host as the last polls saw it.
#[derive(Debug, Clone)]
pub(crate) struct HostLive {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) cluster: Option<String>,
    pub(crate) reach: Reach,
    pub(crate) quorate: Option<bool>,
    pub(crate) nodes: BTreeMap<String, Node>,
    pub(crate) guests: BTreeMap<u32, Guest>,
    pub(crate) storage: Vec<Storage>,
    pub(crate) extras: Extras,
    counters: HashMap<u32, Counter>,
    pub(crate) slow_at: Option<DateTime<Utc>>,
    pub(crate) slower_at: Option<DateTime<Utc>>,
}

impl HostLive {
    fn new(row: &HostRow) -> Self {
        Self {
            id: row.id,
            name: row.name.clone(),
            cluster: row.cluster.clone(),
            reach: Reach::Pending,
            quorate: None,
            nodes: BTreeMap::new(),
            guests: BTreeMap::new(),
            storage: Vec::new(),
            extras: Extras::default(),
            counters: HashMap::new(),
            slow_at: None,
            slower_at: None,
        }
    }

    pub(crate) fn node_id(&self, node: &str) -> String {
        format!("{}/{node}", self.name)
    }

    /// Names of the nodes that answer.
    pub(crate) fn online(&self) -> Vec<String> {
        self.nodes
            .values()
            .filter(|node| node.status == NodeStatus::Online)
            .map(|node| node.name.clone())
            .collect()
    }
}

#[derive(Debug, Default)]
struct State {
    hosts: BTreeMap<Uuid, HostLive>,
    alerts: Alerts,
    restored: bool,
    updated_at: Option<DateTime<Utc>>,
}

type Cached = (DateTime<Utc>, Arc<Conn>);

/// The module's shared state, one per server ([`live`]).
#[derive(Debug)]
pub(crate) struct Live {
    state: Mutex<State>,
    events: broadcast::Sender<Event>,
    /// Polls at once, as after a host was added.
    pub(crate) wake: Notify,
    conns: Mutex<HashMap<Uuid, Cached>>,
}

impl Default for Live {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            events: broadcast::channel(BUFFER).0,
            wake: Notify::new(),
            conns: Mutex::default(),
        }
    }
}

pub(crate) fn live(state: &AppState) -> Arc<Live> {
    state.extension(Live::default)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "byte counters stay far below 2^53"
)]
pub(crate) fn float(n: u64) -> f64 {
    n as f64
}

impl Live {
    pub(crate) fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    fn publish(&self, events: Vec<Event>) {
        for event in events {
            if self.events.send(event).is_err() {
                debug!("no Proxmox stream is open");
                return;
            }
        }
    }

    /// Drops everything, as when the module is turned off.
    pub(crate) fn reset(&self) {
        *lock(&self.state) = State::default();
        lock(&self.conns).clear();
    }

    /// Whether the open alerts were read back from the database.
    pub(crate) fn restored(&self) -> bool {
        lock(&self.state).restored
    }

    pub(crate) fn restore(&self, open: Vec<(Uuid, Alert)>) {
        let mut state = lock(&self.state);
        state.alerts.restore(open);
        state.restored = true;
    }

    pub(crate) fn conn(&self, id: Uuid, updated_at: DateTime<Utc>) -> Option<Arc<Conn>> {
        lock(&self.conns)
            .get(&id)
            .filter(|(at, _)| *at == updated_at)
            .map(|(_, conn)| Arc::clone(conn))
    }

    pub(crate) fn keep_conn(&self, id: Uuid, updated_at: DateTime<Utc>, conn: &Arc<Conn>) {
        lock(&self.conns).insert(id, (updated_at, Arc::clone(conn)));
    }

    /// Keeps the hosts in `rows` and forgets the others; their alerts clear.
    pub(crate) fn retain(&self, rows: &[HostRow]) -> Vec<Change> {
        let keep: BTreeSet<Uuid> = rows.iter().map(|row| row.id).collect();
        lock(&self.conns).retain(|id, _| keep.contains(id));
        let mut state = lock(&self.state);
        let gone: Vec<Uuid> = state
            .hosts
            .keys()
            .filter(|id| !keep.contains(id))
            .copied()
            .collect();
        let mut changes = Vec::new();
        for id in &gone {
            state.hosts.remove(id);
            changes.extend(state.alerts.forget(*id));
        }
        for row in rows {
            let host = state
                .hosts
                .entry(row.id)
                .or_insert_with(|| HostLive::new(row));
            if host.name != row.name || host.cluster != row.cluster {
                *host = HostLive::new(row);
            }
        }
        drop(state);
        if !gone.is_empty() {
            self.publish(vec![Event::Snapshot]);
        }
        changes
    }

    /// Takes in one 5-second poll of `host`.
    pub(crate) fn apply_fast(
        &self,
        host: Uuid,
        polled: Result<Fast, (&'static str, String)>,
        now: DateTime<Utc>,
    ) {
        let events = {
            let mut state = lock(&self.state);
            state.updated_at = Some(now);
            let Some(live) = state.hosts.get_mut(&host) else {
                return;
            };
            match polled {
                Ok(fast) => merge_fast(live, &fast, now),
                Err((code, error)) => unreachable_now(live, code, error),
            }
        };
        self.publish(events);
    }

    pub(crate) fn apply_slow(&self, host: Uuid, slow: Slow) {
        let mut state = lock(&self.state);
        if let Some(live) = state.hosts.get_mut(&host) {
            merge_slow(live, slow);
        }
    }

    pub(crate) fn apply_slower(&self, host: Uuid, slower: Slower) {
        let mut state = lock(&self.state);
        if let Some(live) = state.hosts.get_mut(&host) {
            merge_slower(live, slower);
        }
    }

    /// Marks the slow reads of `host` as started; false when they are not due.
    pub(crate) fn due(
        &self,
        host: Uuid,
        now: DateTime<Utc>,
        slow: Duration,
        slower: Duration,
    ) -> (bool, bool) {
        let mut state = lock(&self.state);
        let Some(live) = state.hosts.get_mut(&host) else {
            return (false, false);
        };
        if live.reach != Reach::Ok {
            return (false, false);
        }
        let slow_due = live.slow_at.is_none_or(|at| now - at >= slow);
        let slower_due = live.slower_at.is_none_or(|at| now - at >= slower);
        if slow_due {
            live.slow_at = Some(now);
        }
        if slower_due {
            live.slower_at = Some(now);
        }
        (slow_due, slower_due)
    }

    /// Runs the alert rules over every host and announces what opened and cleared.
    pub(crate) fn evaluate(&self, thresholds: &Thresholds, now: DateTime<Utc>) -> Vec<Change> {
        let mut state = lock(&self.state);
        let looks: Vec<(Uuid, Look)> = state
            .hosts
            .values()
            .map(|host| (host.id, look(host, thresholds)))
            .collect();
        let mut changes = Vec::new();
        for (host, seen) in looks {
            changes.extend(
                state
                    .alerts
                    .observe(host, seen, now, |kind| sustain(kind, thresholds)),
            );
        }
        drop(state);
        self.announce(&changes);
        changes
    }

    pub(crate) fn announce(&self, changes: &[Change]) {
        self.publish(
            changes
                .iter()
                .map(|change| match change {
                    Change::Opened { alert, .. } => Event::Alert(Box::new(alert.clone())),
                    Change::Cleared { alert, .. } => Event::Cleared(alert.id.clone()),
                })
                .collect(),
        );
    }

    /// How each host's last poll went: when it answered, its error and its nodes.
    pub(crate) fn reach(&self) -> BTreeMap<Uuid, (Reach, Vec<String>)> {
        lock(&self.state)
            .hosts
            .values()
            .map(|host| {
                (
                    host.id,
                    (host.reach.clone(), host.nodes.keys().cloned().collect()),
                )
            })
            .collect()
    }

    pub(crate) fn host(&self, id: Uuid) -> Option<HostLive> {
        lock(&self.state).hosts.get(&id).cloned()
    }

    pub(crate) fn alerts(&self) -> Vec<Alert> {
        lock(&self.state).alerts.list()
    }

    pub(crate) fn overview(&self) -> Overview {
        let state = lock(&self.state);
        overview_of(state.hosts.values(), state.alerts.list(), state.updated_at)
    }

    /// The host and node name of node id `id`.
    pub(crate) fn find_node(&self, id: &str) -> Option<(Uuid, String)> {
        let state = lock(&self.state);
        state.hosts.values().find_map(|host| {
            host.nodes
                .values()
                .find(|node| node.id == id)
                .map(|node| (host.id, node.name.clone()))
        })
    }

    /// The host of guest id `id`, the guest's node name, type and vmid.
    pub(crate) fn find_guest(&self, id: &str) -> Option<(Uuid, String, GuestType, u32)> {
        let state = lock(&self.state);
        state.hosts.values().find_map(|host| {
            host.guests
                .values()
                .find(|guest| guest.id == id)
                .map(|guest| {
                    let node = guest
                        .node
                        .rsplit_once('/')
                        .map_or_else(|| guest.node.clone(), |(_, name)| name.to_owned());
                    (host.id, node, guest.kind, guest.vmid)
                })
        })
    }

    /// The host of storage id `id`, its node name and storage name.
    pub(crate) fn find_storage(&self, id: &str) -> Option<(Uuid, String, String)> {
        let state = lock(&self.state);
        state.hosts.values().find_map(|host| {
            host.storage.iter().find(|s| s.id == id).map(|s| {
                let node = s
                    .node
                    .rsplit_once('/')
                    .map_or_else(|| s.node.clone(), |(_, name)| name.to_owned());
                (host.id, node, s.name.clone())
            })
        })
    }

    pub(crate) fn node_detail(&self, id: &str) -> Option<NodeDetail> {
        let state = lock(&self.state);
        state.hosts.values().find_map(|host| {
            let node = host.nodes.values().find(|node| node.id == id)?;
            Some(NodeDetail {
                node: node.clone(),
                guests: host
                    .guests
                    .values()
                    .filter(|guest| guest.node == node.id)
                    .cloned()
                    .collect(),
                storage: host
                    .storage
                    .iter()
                    .filter(|s| s.node == node.id)
                    .cloned()
                    .collect(),
                disks: host
                    .extras
                    .disks
                    .as_ref()
                    .and_then(|disks| disks.get(&node.name))
                    .cloned()
                    .unwrap_or_default(),
                zfs: host
                    .extras
                    .pools
                    .as_ref()
                    .and_then(|pools| pools.get(&node.name))
                    .cloned()
                    .unwrap_or_default(),
                ha: host
                    .extras
                    .ha
                    .iter()
                    .filter(|item| {
                        item.node.as_deref().is_none_or(|n| n == node.name)
                            || matches!(item.kind.as_deref(), Some("quorum" | "master"))
                    })
                    .cloned()
                    .collect(),
            })
        })
    }

    pub(crate) fn guests(&self) -> Vec<Guest> {
        lock(&self.state)
            .hosts
            .values()
            .flat_map(|host| host.guests.values().cloned())
            .collect()
    }

    pub(crate) fn storage(&self) -> Vec<Storage> {
        lock(&self.state)
            .hosts
            .values()
            .flat_map(|host| host.storage.iter().cloned())
            .collect()
    }
}

fn unreachable_now(live: &mut HostLive, code: &'static str, error: String) -> Vec<Event> {
    live.reach = Reach::Unreachable { code, error };
    live.quorate = None;
    live.nodes
        .values_mut()
        .filter(|node| node.status != NodeStatus::Unknown)
        .map(|node| {
            node.status = NodeStatus::Unknown;
            Event::Node(Box::new(node.clone()))
        })
        .collect()
}

fn version_of(pveversion: &str) -> Option<String> {
    pveversion.split('/').nth(1).map(str::to_owned)
}

fn kernel_of(status: &RawStatus) -> Option<String> {
    status.current_kernel.release.clone().or_else(|| {
        status
            .kversion
            .as_deref()
            .and_then(|text| text.split_whitespace().nth(1))
            .map(str::to_owned)
    })
}

fn load_of(status: &RawStatus) -> Option<Vec<f64>> {
    let load: Vec<f64> = status.loadavg.iter().filter_map(lenient::float).collect();
    (load.len() == 3).then_some(load)
}

pub(crate) fn tags_of(text: Option<&str>) -> Vec<String> {
    text.unwrap_or_default()
        .split([';', ',', ' '])
        .filter(|tag| !tag.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Rates from the guest's byte counters, taken over at least [`RATE_WINDOW_S`].
fn advance(previous: Option<Counter>, netin: u64, netout: u64, now: DateTime<Utc>) -> Counter {
    let Some(previous) = previous else {
        return Counter {
            netin,
            netout,
            at: now,
            rate: (None, None),
        };
    };
    let seconds = (now - previous.at).as_seconds_f64();
    if netin < previous.netin || netout < previous.netout {
        return Counter {
            netin,
            netout,
            at: now,
            rate: (Some(0.0), Some(0.0)),
        };
    }
    if seconds < RATE_WINDOW_S {
        return previous;
    }
    Counter {
        netin,
        netout,
        at: now,
        rate: (
            Some(float(netin - previous.netin) / seconds),
            Some(float(netout - previous.netout) / seconds),
        ),
    }
}

fn guest_from(
    live: &mut HostLive,
    res: &Resource,
    kind: GuestType,
    now: DateTime<Utc>,
) -> Option<Guest> {
    let vmid = res.vmid?;
    let node = res.node.as_deref()?;
    let running = res.status.as_deref() == Some("running");
    let rate = if let (true, Some(netin), Some(netout)) = (running, res.netin, res.netout) {
        let counter = advance(live.counters.get(&vmid).copied(), netin, netout, now);
        live.counters.insert(vmid, counter);
        counter.rate
    } else {
        live.counters.remove(&vmid);
        (None, None)
    };
    Some(Guest {
        id: format!("{}/{vmid}", live.name),
        vmid,
        name: res.name.clone().unwrap_or_else(|| vmid.to_string()),
        kind,
        node: live.node_id(node),
        status: res.status.clone().unwrap_or_else(|| "unknown".to_owned()),
        cpu: running.then_some(res.cpu).flatten(),
        cpus: res.maxcpu,
        mem_used: running.then_some(res.mem).flatten(),
        mem_total: res.maxmem,
        disk_used: res.disk.filter(|used| *used > 0),
        disk_total: res.maxdisk,
        net_in_bps: rate.0,
        net_out_bps: rate.1,
        uptime_s: running.then_some(res.uptime).flatten(),
        tags: tags_of(res.tags.as_deref()),
    })
}

fn storage_from(live: &HostLive, res: &Resource) -> Option<Storage> {
    let node = res.node.as_deref()?;
    let name = res.storage.clone()?;
    Some(Storage {
        id: format!("{}/{node}/{name}", live.name),
        node: live.node_id(node),
        name,
        kind: res.plugintype.clone().unwrap_or_default(),
        shared: res.shared,
        used: res.disk,
        total: res.maxdisk.filter(|total| *total > 0),
        content: res
            .content
            .as_deref()
            .unwrap_or_default()
            .split(',')
            .filter(|c| !c.is_empty())
            .map(str::to_owned)
            .collect(),
    })
}

fn node_from(
    live: &HostLive,
    res: &Resource,
    status: Option<&RawStatus>,
    now: DateTime<Utc>,
) -> Option<Node> {
    let name = res.node.clone()?;
    let previous = live.nodes.get(&name);
    let online = res.status.as_deref() == Some("online");
    let state = match res.status.as_deref() {
        Some("online") => NodeStatus::Online,
        Some("offline") => NodeStatus::Offline,
        _ => NodeStatus::Unknown,
    };
    let status = status.filter(|_| online);
    let metric = |from_status: Option<u64>, from_res: Option<u64>| {
        if online {
            from_status.or(from_res)
        } else {
            None
        }
    };
    let (net_in, net_out) = live.extras.net.get(&name).copied().unwrap_or_default();
    let id = live.node_id(&name);
    let on_node = live.guests.values().filter(|guest| guest.node == id);
    let guests_total = u32::try_from(on_node.clone().count()).unwrap_or(u32::MAX);
    let guests_running = u32::try_from(on_node.filter(|guest| guest.status == "running").count())
        .unwrap_or(u32::MAX);
    Some(Node {
        host_id: live.id,
        cluster: live.name.clone(),
        status: state,
        uptime_s: metric(status.and_then(|s| s.uptime), res.uptime),
        cpu: if online {
            res.cpu.or(status.and_then(|s| s.cpu))
        } else {
            None
        },
        cpus: status.and_then(|s| s.cpuinfo.cpus).or(res.maxcpu),
        load: status.and_then(load_of),
        mem_used: metric(status.and_then(|s| s.memory.used), res.mem),
        mem_total: status.and_then(|s| s.memory.total).or(res.maxmem),
        swap_used: metric(status.and_then(|s| s.swap.used), None),
        swap_total: status.and_then(|s| s.swap.total),
        rootfs_used: metric(status.and_then(|s| s.rootfs.used), res.disk),
        rootfs_total: status.and_then(|s| s.rootfs.total).or(res.maxdisk),
        net_in_bps: online.then_some(net_in).flatten(),
        net_out_bps: online.then_some(net_out).flatten(),
        pve_version: status
            .and_then(|s| s.pveversion.as_deref())
            .and_then(version_of)
            .or_else(|| previous.and_then(|p| p.pve_version.clone())),
        kernel: status
            .and_then(kernel_of)
            .or_else(|| previous.and_then(|p| p.kernel.clone())),
        updates_pending: live.extras.updates.get(&name).copied(),
        guests_running,
        guests_total,
        last_seen: if status.is_some() {
            Some(now)
        } else {
            previous.and_then(|p| p.last_seen)
        },
        id,
        name,
    })
}

/// Replaces the host's nodes, guests and storage with one poll's, and returns what changed.
pub(crate) fn merge_fast(live: &mut HostLive, fast: &Fast, now: DateTime<Utc>) -> Vec<Event> {
    live.reach = Reach::Ok;
    live.quorate = if live.cluster.is_some() {
        fast.members
            .iter()
            .find(|member| member.kind == "cluster")
            .map(|cluster| cluster.quorate)
    } else {
        Some(true)
    };
    let mut guests = BTreeMap::new();
    let mut storage = Vec::new();
    for res in &fast.resources {
        let kind = match res.kind.as_str() {
            "qemu" => GuestType::Qemu,
            "lxc" => GuestType::Lxc,
            "storage" => {
                storage.extend(storage_from(live, res));
                continue;
            }
            _ => continue,
        };
        if res.template {
            continue;
        }
        if let Some(guest) = guest_from(live, res, kind, now) {
            guests.insert(guest.vmid, guest);
        }
    }
    live.counters.retain(|vmid, _| guests.contains_key(vmid));
    let old_guests = mem::replace(&mut live.guests, guests);
    live.storage = storage;
    let nodes: BTreeMap<String, Node> = fast
        .resources
        .iter()
        .filter(|res| res.kind == "node")
        .filter_map(|res| {
            let status = res.node.as_ref().and_then(|name| fast.statuses.get(name));
            node_from(live, res, status, now)
        })
        .map(|node| (node.name.clone(), node))
        .collect();
    let old_nodes = mem::replace(&mut live.nodes, nodes);
    let known: BTreeSet<&String> = live.nodes.keys().collect();
    if let Some(disks) = live.extras.disks.as_mut() {
        disks.retain(|name, _| known.contains(name));
    }
    if let Some(pools) = live.extras.pools.as_mut() {
        pools.retain(|name, _| known.contains(name));
    }
    changes(&old_nodes, &live.nodes, &old_guests, &live.guests)
}

fn changes(
    old_nodes: &BTreeMap<String, Node>,
    nodes: &BTreeMap<String, Node>,
    old_guests: &BTreeMap<u32, Guest>,
    guests: &BTreeMap<u32, Guest>,
) -> Vec<Event> {
    let same_members = old_nodes.keys().eq(nodes.keys()) && old_guests.keys().eq(guests.keys());
    if !same_members {
        return vec![Event::Snapshot];
    }
    let nodes = nodes
        .iter()
        .filter(|(name, node)| old_nodes.get(*name) != Some(*node))
        .map(|(_, node)| Event::Node(Box::new(node.clone())));
    let guests = guests
        .iter()
        .filter(|(vmid, guest)| old_guests.get(*vmid) != Some(*guest))
        .map(|(_, guest)| Event::Guest(Box::new(guest.clone())));
    nodes.chain(guests).collect()
}

fn merge_slow(live: &mut HostLive, slow: Slow) {
    if let Some(ha) = slow.ha {
        live.extras.ha = ha
            .into_iter()
            .map(|entry| HaItem {
                node: entry.node.map(|n| live.node_id(&n)),
                id: entry.id,
                kind: entry.kind,
                sid: entry.sid,
                status: entry.status,
                state: entry.state,
            })
            .collect();
    }
    if !slow.pools.is_empty() {
        let pools = live.extras.pools.get_or_insert_default();
        for (node, entries) in slow.pools {
            let id = format!("{}/{node}", live.name);
            pools.insert(
                node,
                entries
                    .into_iter()
                    .map(|pool| Pool {
                        node: id.clone(),
                        name: pool.name,
                        health: pool.health,
                        size: pool.size,
                        alloc: pool.alloc,
                        free: pool.free,
                        frag: pool.frag,
                    })
                    .collect(),
            );
        }
    }
    live.extras.net.extend(slow.net);
    if let Some(backups) = slow.backups {
        live.extras.failed_backups = Some(failed_backups(live, &backups));
    }
}

fn merge_slower(live: &mut HostLive, slower: Slower) {
    if !slower.disks.is_empty() {
        let disks = live.extras.disks.get_or_insert_default();
        for (node, entries) in slower.disks {
            let id = format!("{}/{node}", live.name);
            disks.insert(
                node,
                entries
                    .into_iter()
                    .map(|disk| Disk {
                        node: id.clone(),
                        devpath: disk.devpath,
                        model: disk.model,
                        serial: disk.serial,
                        kind: disk.kind,
                        size: disk.size,
                        health: disk.health,
                        wearout: disk.wearout,
                        used: disk.used,
                    })
                    .collect(),
            );
        }
    }
    live.extras.updates.extend(slower.updates);
}

/// Backups whose latest run on their node failed. A run that ended with warnings counts as done.
fn failed_backups(live: &HostLive, tasks: &[TaskEntry]) -> Vec<Found> {
    let mut latest: BTreeMap<(&str, &str), &TaskEntry> = BTreeMap::new();
    for task in tasks
        .iter()
        .filter(|t| t.kind == "vzdump" && t.status.is_some())
    {
        let key = (task.node.as_str(), task.id.as_str());
        let newer = latest
            .get(&key)
            .is_none_or(|seen| seen.starttime < task.starttime);
        if newer {
            latest.insert(key, task);
        }
    }
    latest
        .into_values()
        .filter_map(|task| {
            let status = task.status.as_deref()?;
            if status == "OK" || status.starts_with("WARNINGS") {
                return None;
            }
            let (target, what) = if task.id.is_empty() {
                (
                    format!("node:{}", live.node_id(&task.node)),
                    format!("The backup job on {}", task.node),
                )
            } else {
                (
                    format!("guest:{}/{}", live.name, task.id),
                    format!("The backup of {} on {}", task.id, task.node),
                )
            };
            Some(Found {
                kind: AlertKind::BackupFailed,
                severity: Severity::Warning,
                target,
                message: format!("{what} failed: {status}"),
            })
        })
        .collect()
}

fn share(used: Option<u64>, total: Option<u64>) -> Option<f64> {
    match (used, total) {
        (Some(used), Some(total)) if total > 0 => Some(float(used) / float(total)),
        _ => None,
    }
}

fn percent(fraction: f64) -> String {
    format!("{:.0}%", fraction * 100.0)
}

fn node_findings(host: &HostLive, thresholds: &Thresholds) -> Vec<Found> {
    let mut found = Vec::new();
    for node in host.nodes.values() {
        let target = format!("node:{}", node.id);
        if node.status == NodeStatus::Offline {
            found.push(Found {
                kind: AlertKind::NodeOffline,
                severity: Severity::Critical,
                target,
                message: format!("{} is offline", node.name),
            });
            continue;
        }
        if let Some(cpu) = node.cpu.filter(|cpu| *cpu >= thresholds.cpu) {
            found.push(Found {
                kind: AlertKind::CpuHigh,
                severity: Severity::Warning,
                target: target.clone(),
                message: format!("{} CPU at {}", node.name, percent(cpu)),
            });
        }
        if let Some(mem) = share(node.mem_used, node.mem_total).filter(|m| *m >= thresholds.mem) {
            found.push(Found {
                kind: AlertKind::MemHigh,
                severity: Severity::Warning,
                target,
                message: format!("{} memory at {}", node.name, percent(mem)),
            });
        }
    }
    found
}

fn storage_findings(host: &HostLive, thresholds: &Thresholds) -> Vec<Found> {
    let mut shared_seen = BTreeSet::new();
    host.storage
        .iter()
        .filter(|s| !s.shared || shared_seen.insert(s.name.clone()))
        .filter_map(|s| {
            let full = share(s.used, s.total).filter(|f| *f >= thresholds.storage)?;
            let place = if s.shared {
                host.cluster.clone().unwrap_or_else(|| host.name.clone())
            } else {
                s.node.rsplit('/').next().unwrap_or_default().to_owned()
            };
            Some(Found {
                kind: AlertKind::StorageFull,
                severity: Severity::Warning,
                target: format!("storage:{}", s.id),
                message: format!("Storage {} on {place} is {} full", s.name, percent(full)),
            })
        })
        .collect()
}

fn disk_findings(disks: &BTreeMap<String, Vec<Disk>>) -> Vec<Found> {
    disks
        .iter()
        .flat_map(|(node, disks)| disks.iter().map(move |disk| (node, disk)))
        .filter_map(|(node, disk)| {
            let health = disk
                .health
                .as_deref()
                .unwrap_or_default()
                .to_ascii_uppercase();
            let target = format!("disk:{}:{}", disk.node, disk.devpath);
            if !matches!(health.as_str(), "" | "PASSED" | "OK" | "UNKNOWN") {
                return Some(Found {
                    kind: AlertKind::DiskFailing,
                    severity: Severity::Critical,
                    target,
                    message: format!("SMART says {} on {node} is failing: {health}", disk.devpath),
                });
            }
            let left = disk.wearout.filter(|left| *left <= WEAROUT_LEFT)?;
            Some(Found {
                kind: AlertKind::DiskFailing,
                severity: Severity::Warning,
                target,
                message: format!(
                    "{} on {node} has {left}% of its rated life left",
                    disk.devpath
                ),
            })
        })
        .collect()
}

fn pool_findings(pools: &BTreeMap<String, Vec<Pool>>) -> Vec<Found> {
    pools
        .iter()
        .flat_map(|(node, pools)| pools.iter().map(move |pool| (node, pool)))
        .filter_map(|(node, pool)| {
            let health = pool.health.as_deref().unwrap_or("UNKNOWN");
            if health == "ONLINE" {
                return None;
            }
            let severity = if health == "DEGRADED" {
                Severity::Warning
            } else {
                Severity::Critical
            };
            Some(Found {
                kind: AlertKind::ZfsDegraded,
                severity,
                target: format!("pool:{}/{}", pool.node, pool.name),
                message: format!("ZFS pool {} on {node} is {health}", pool.name),
            })
        })
        .collect()
}

/// The alert conditions of `host` now, and which kinds its data lets the rules judge.
pub(crate) fn look(host: &HostLive, thresholds: &Thresholds) -> Look {
    let mut kinds: BTreeSet<AlertKind> = BTreeSet::from([AlertKind::HostUnreachable]);
    let mut found = Vec::new();
    match &host.reach {
        Reach::Pending => return Look::default(),
        Reach::Unreachable { code, error } => {
            let what = if *code == "token_invalid" {
                "refuses the monitoring token"
            } else if *code == "fingerprint_mismatch" {
                "shows another certificate"
            } else {
                "cannot be read"
            };
            found.push(Found {
                kind: AlertKind::HostUnreachable,
                severity: Severity::Critical,
                target: format!("host:{}", host.id),
                message: format!("{} {what}: {error}", host.name),
            });
            return Look { kinds, found };
        }
        Reach::Ok => {}
    }
    kinds.extend([
        AlertKind::NodeOffline,
        AlertKind::CpuHigh,
        AlertKind::MemHigh,
        AlertKind::StorageFull,
        AlertKind::QuorumLost,
    ]);
    found.extend(node_findings(host, thresholds));
    found.extend(storage_findings(host, thresholds));
    if host.cluster.is_some() && host.quorate == Some(false) {
        found.push(Found {
            kind: AlertKind::QuorumLost,
            severity: Severity::Critical,
            target: format!("cluster:{}", host.name),
            message: format!("Cluster {} lost quorum", host.name),
        });
    }
    if let Some(disks) = &host.extras.disks {
        kinds.insert(AlertKind::DiskFailing);
        found.extend(disk_findings(disks));
    }
    if let Some(pools) = &host.extras.pools {
        kinds.insert(AlertKind::ZfsDegraded);
        found.extend(pool_findings(pools));
    }
    if let Some(backups) = &host.extras.failed_backups {
        kinds.insert(AlertKind::BackupFailed);
        found.extend(backups.iter().cloned());
    }
    Look { kinds, found }
}

fn overview_of<'a>(
    hosts: impl Iterator<Item = &'a HostLive>,
    alerts: Vec<Alert>,
    updated_at: Option<DateTime<Utc>>,
) -> Overview {
    let mut clusters = Vec::new();
    let mut nodes = Vec::new();
    let mut totals = Totals::default();
    for host in hosts {
        let online = host
            .nodes
            .values()
            .filter(|n| n.status == NodeStatus::Online)
            .count();
        clusters.push(ClusterSummary {
            id: host.name.clone(),
            host_id: host.id,
            name: host.cluster.clone().unwrap_or_else(|| host.name.clone()),
            standalone: host.cluster.is_none(),
            quorate: if host.reach == Reach::Ok {
                host.quorate
            } else {
                None
            },
            nodes_total: u32::try_from(host.nodes.len()).unwrap_or(u32::MAX),
            nodes_online: u32::try_from(online).unwrap_or(u32::MAX),
        });
        for node in host.nodes.values() {
            let cpus = node.cpus.unwrap_or_default();
            totals.cpu_total += cpus;
            totals.cpu_used += node.cpu.unwrap_or_default() * f64::from(cpus);
            totals.mem_used += node.mem_used.unwrap_or_default();
            totals.mem_total += node.mem_total.unwrap_or_default();
            nodes.push(node.clone());
        }
        let mut shared_seen = BTreeSet::new();
        for s in host
            .storage
            .iter()
            .filter(|s| !s.shared || shared_seen.insert(s.name.clone()))
        {
            totals.disk_used += s.used.unwrap_or_default();
            totals.disk_total += s.total.unwrap_or_default();
        }
        totals.guests_total += u32::try_from(host.guests.len()).unwrap_or(u32::MAX);
        totals.guests_running += u32::try_from(
            host.guests
                .values()
                .filter(|g| g.status == "running")
                .count(),
        )
        .unwrap_or(u32::MAX);
    }
    Overview {
        clusters,
        nodes,
        totals,
        alerts,
        updated_at,
    }
}
