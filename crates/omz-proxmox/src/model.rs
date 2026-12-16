//! Request and answer bodies of the `proxmox.*` operations.
//! Ids: a cluster is its name, or the node's name for a standalone host; a node is `<cluster>/<node>`,
//! a guest `<cluster>/<vmid>` and a storage `<cluster>/<node>/<storage>`.
//! Every `node` field holds a node id.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NodeStatus {
    Online,
    Offline,
    /// The host does not answer, so the last values shown are old.
    Unknown,
}

/// A Proxmox VE node.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Node {
    pub id: String,
    pub host_id: Uuid,
    pub cluster: String,
    pub name: String,
    pub status: NodeStatus,
    pub uptime_s: Option<u64>,
    /// Share of all CPUs in use, 0 to 1.
    pub cpu: Option<f64>,
    pub cpus: Option<u32>,
    /// Load averages over 1, 5 and 15 minutes.
    pub load: Option<Vec<f64>>,
    pub mem_used: Option<u64>,
    pub mem_total: Option<u64>,
    pub swap_used: Option<u64>,
    pub swap_total: Option<u64>,
    pub rootfs_used: Option<u64>,
    pub rootfs_total: Option<u64>,
    /// Bytes per second, averaged over the last minute.
    pub net_in_bps: Option<f64>,
    pub net_out_bps: Option<f64>,
    pub pve_version: Option<String>,
    pub kernel: Option<String>,
    /// Packages with an update; null until the first check, which runs every 30 minutes.
    pub updates_pending: Option<u32>,
    pub guests_running: u32,
    pub guests_total: u32,
    /// When the node last answered.
    pub last_seen: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum GuestType {
    Qemu,
    Lxc,
}

impl GuestType {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Qemu => "qemu",
            Self::Lxc => "lxc",
        }
    }
}

/// A virtual machine or container. Templates are left out.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Guest {
    pub id: String,
    pub vmid: u32,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: GuestType,
    pub node: String,
    /// `running`, `stopped`, `paused` and the other states Proxmox reports.
    pub status: String,
    /// Share of the guest's own CPUs in use, 0 to 1.
    pub cpu: Option<f64>,
    pub cpus: Option<u32>,
    pub mem_used: Option<u64>,
    pub mem_total: Option<u64>,
    pub disk_used: Option<u64>,
    pub disk_total: Option<u64>,
    pub net_in_bps: Option<f64>,
    pub net_out_bps: Option<f64>,
    pub uptime_s: Option<u64>,
    pub tags: Vec<String>,
}

/// A storage as one node sees it. Shared storage shows once per node.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Storage {
    pub id: String,
    pub node: String,
    pub name: String,
    /// The storage plugin: `dir`, `lvmthin`, `zfspool`, `nfs`, `rbd` and so on.
    #[serde(rename = "type")]
    pub kind: String,
    pub shared: bool,
    pub used: Option<u64>,
    pub total: Option<u64>,
    pub content: Vec<String>,
}

/// A disk with its SMART verdict.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Disk {
    pub node: String,
    pub devpath: String,
    pub model: Option<String>,
    pub serial: Option<String>,
    /// `ssd`, `hdd`, `nvme`, `usb` or `unknown`.
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub size: Option<u64>,
    /// `PASSED` or `OK` when SMART is happy, `FAILED` when not, `UNKNOWN` without SMART.
    pub health: Option<String>,
    /// Percent of rated life left, for SSDs that report it.
    pub wearout: Option<u32>,
    /// What uses the disk: `LVM`, `ZFS`, `partitions`, `mounted` and so on.
    pub used: Option<String>,
}

/// A ZFS pool.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Pool {
    pub node: String,
    pub name: String,
    /// `ONLINE`, `DEGRADED`, `FAULTED`, `OFFLINE`, `UNAVAIL` or `REMOVED`.
    pub health: Option<String>,
    pub size: Option<u64>,
    pub alloc: Option<u64>,
    pub free: Option<u64>,
    /// Fragmentation in percent.
    pub frag: Option<u64>,
}

/// One line of the HA manager's status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct HaItem {
    pub id: String,
    /// `quorum`, `master`, `lrm`, `service` or `fencing`.
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub node: Option<String>,
    pub sid: Option<String>,
    pub status: Option<String>,
    pub state: Option<String>,
}

/// A node with what runs on it and its health extras.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct NodeDetail {
    #[serde(flatten)]
    pub node: Node,
    pub guests: Vec<Guest>,
    pub storage: Vec<Storage>,
    pub disks: Vec<Disk>,
    pub zfs: Vec<Pool>,
    /// The cluster's HA status lines about this node, with the quorum and master lines.
    pub ha: Vec<HaItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ClusterSummary {
    pub id: String,
    pub host_id: Uuid,
    pub name: String,
    /// A host enrolled on its own, not in a Proxmox cluster.
    pub standalone: bool,
    /// Null while the host does not answer.
    pub quorate: Option<bool>,
    pub nodes_total: u32,
    pub nodes_online: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, ToSchema)]
pub struct Totals {
    /// CPUs in use, in CPUs.
    pub cpu_used: f64,
    pub cpu_total: u32,
    pub mem_used: u64,
    pub mem_total: u64,
    /// Storage, with shared storage counted once per cluster.
    pub disk_used: u64,
    pub disk_total: u64,
    pub guests_running: u32,
    pub guests_total: u32,
}

/// Everything at a glance; also the first `snapshot` event of `proxmox.events`.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct Overview {
    pub clusters: Vec<ClusterSummary>,
    pub nodes: Vec<Node>,
    pub totals: Totals,
    pub alerts: Vec<Alert>,
    /// When the last poll ended; null before the first.
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Warning,
    Critical,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    NodeOffline,
    CpuHigh,
    MemHigh,
    StorageFull,
    DiskFailing,
    ZfsDegraded,
    BackupFailed,
    QuorumLost,
    HostUnreachable,
}

impl AlertKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::NodeOffline => "node_offline",
            Self::CpuHigh => "cpu_high",
            Self::MemHigh => "mem_high",
            Self::StorageFull => "storage_full",
            Self::DiskFailing => "disk_failing",
            Self::ZfsDegraded => "zfs_degraded",
            Self::BackupFailed => "backup_failed",
            Self::QuorumLost => "quorum_lost",
            Self::HostUnreachable => "host_unreachable",
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == text)
    }

    pub(crate) const ALL: [Self; 9] = [
        Self::NodeOffline,
        Self::CpuHigh,
        Self::MemHigh,
        Self::StorageFull,
        Self::DiskFailing,
        Self::ZfsDegraded,
        Self::BackupFailed,
        Self::QuorumLost,
        Self::HostUnreachable,
    ];
}

/// Something wrong now. `target` is `node:<id>`, `guest:<id>`, `storage:<id>`, `disk:<node id>:<devpath>`,
/// `pool:<node id>/<pool>`, `cluster:<id>` or `host:<host id>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Alert {
    /// `<kind>:<target>`.
    pub id: String,
    pub severity: Severity,
    pub kind: AlertKind,
    pub target: String,
    pub message: String,
    pub since: DateTime<Utc>,
}

/// The `alert_cleared` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct AlertCleared {
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Timeframe {
    Hour,
    Day,
    Week,
    Month,
    Year,
}

impl Timeframe {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Hour => "hour",
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Year => "year",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub enum Consolidation {
    #[default]
    #[serde(rename = "AVERAGE")]
    Average,
    #[serde(rename = "MAX")]
    Max,
}

impl Consolidation {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Average => "AVERAGE",
            Self::Max => "MAX",
        }
    }
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct HistoryParams {
    /// `node:<id>`, `guest:<id>` or `storage:<id>`.
    pub target: String,
    /// Default `hour`.
    pub timeframe: Option<Timeframe>,
    /// Default `AVERAGE`.
    pub cf: Option<Consolidation>,
}

/// Points of one target's history, all of the same length as `time`; `null` marks a gap.
#[derive(Debug, Clone, Default, PartialEq, Serialize, ToSchema)]
pub struct Series {
    /// Unix seconds.
    pub time: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mem_used: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mem_total: Option<Vec<Option<f64>>>,
    /// Bytes per second.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net_in: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net_out: Option<Vec<Option<f64>>>,
    /// Bytes per second.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_read: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_write: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loadavg: Option<Vec<Option<f64>>>,
    /// Share of CPU time waiting on IO, 0 to 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iowait: Option<Vec<Option<f64>>>,
    /// Storage bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used: Option<Vec<Option<f64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<Vec<Option<f64>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct History {
    pub target: String,
    pub timeframe: Timeframe,
    /// Seconds between points.
    pub step_s: i64,
    pub series: Series,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct GuestParams {
    /// A node id.
    pub node: Option<String>,
    #[serde(rename = "type")]
    #[param(rename = "type")]
    pub kind: Option<GuestType>,
    /// `running`, `stopped` and so on.
    pub status: Option<String>,
    /// Part of the name, the vmid or a tag.
    pub q: Option<String>,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct TaskParams {
    /// A node id; without it, the recent tasks of every cluster.
    pub node: Option<String>,
    /// 1 to 500, default 50.
    pub limit: Option<u32>,
    /// Only tasks that failed.
    pub errors: Option<bool>,
}

/// A Proxmox task, such as a backup, a migration or a start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Task {
    pub upid: String,
    pub node: String,
    /// `vzdump`, `qmstart`, `qmigrate`, `vzcreate` and the other task types.
    #[serde(rename = "type")]
    pub kind: String,
    /// The guest or object it worked on, often a vmid.
    pub id: String,
    pub user: String,
    /// `OK`, the error, `WARNINGS: <n>`, or `running`.
    pub status: String,
    /// Whether it ended well or still runs.
    pub ok: bool,
    pub starttime: Option<u64>,
    pub endtime: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct JournalParams {
    /// A node id; without it, the cluster log of every cluster.
    pub node: Option<String>,
    /// 1 to 5000, default 200.
    pub lines: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Lines {
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Thresholds {
    /// Node CPU share, 0 to 1.
    pub cpu: f64,
    /// Node memory share, 0 to 1.
    pub mem: f64,
    /// Storage share, 0 to 1.
    pub storage: f64,
    /// How long a threshold must be crossed before it alerts, in seconds.
    pub sustain_s: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    /// Seconds between polls, 2 to 300.
    pub poll_s: u32,
    pub thresholds: Thresholds,
    /// Whether alerts notify the people holding `proxmox:admin`.
    pub notify: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            poll_s: 5,
            thresholds: Thresholds {
                cpu: 0.9,
                mem: 0.9,
                storage: 0.85,
                sustain_s: 300,
            },
            notify: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum HostStatus {
    /// Answered the last poll.
    Ok,
    Unreachable,
    /// Not polled yet, or the module is off.
    Pending,
}

/// An enrolled cluster or standalone host. The token secret never leaves the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Host {
    pub id: Uuid,
    /// The cluster's name, or the node's name for a standalone host; the prefix of its ids.
    pub name: String,
    pub url: String,
    /// The Proxmox cluster name; null for a standalone host.
    pub cluster: Option<String>,
    pub nodes: Vec<String>,
    pub token_id: String,
    /// SHA-256 of the pinned certificate, lowercase hex; null when the host has a trusted certificate.
    pub fingerprint: Option<String>,
    pub status: HostStatus,
    pub last_error: Option<String>,
    pub added_by: Option<Uuid>,
    pub added_at: DateTime<Utc>,
    pub last_seen: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct HostAdd {
    /// `https://<host>:8006`; a bare host gets port 8006.
    pub url: String,
    /// `omz@pve!omz`.
    pub token_id: String,
    pub token_secret: String,
    /// The certificate's SHA-256 as `pvenode cert info` prints it.
    /// Without it, a certificate the system does not trust is pinned as first seen.
    pub fingerprint: Option<String>,
}

/// What `host_test` found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct HostTest {
    pub ok: bool,
    /// The Proxmox VE version, such as `8.3.0`.
    pub version: Option<String>,
    pub cluster: Option<String>,
    pub nodes: Vec<String>,
    /// `host_unreachable`, `fingerprint_mismatch`, `token_invalid` or `pve_error`.
    pub error_code: Option<String>,
    pub error: Option<String>,
}

/// Where the nodes reach this server, for `proxmox.enroll_code`.
#[derive(Debug, Clone, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct EnrollCodeParams {
    /// The server's address as the Proxmox nodes see it, such as `10.0.0.5` or `omz.lan:7443`;
    /// the server's port when it names none. Without it, the domain or the address this request came to.
    pub address: Option<String>,
}

/// A one-time code and the command that enrolls a host with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct EnrollCode {
    pub code: String,
    pub expires_at: DateTime<Utc>,
    /// Run as root on a Proxmox VE node.
    pub command: String,
}

/// A node's certificate, as the enroll script reads it from `/etc/pve/nodes/<node>/`.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NodeCert {
    pub name: String,
    pub fingerprint: String,
}

/// What `enroll.sh` sends.
#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct EnrollRequest {
    pub code: String,
    /// Where the daemon reaches the node; without it, the address the request came from.
    pub url: Option<String>,
    pub token_id: String,
    pub token_secret: String,
    pub fingerprint: String,
    pub node: String,
    /// Empty or absent for a standalone host.
    pub cluster: Option<String>,
    /// Every node's certificate, so the daemon can fall back to another node.
    #[serde(default)]
    pub nodes: Vec<NodeCert>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Enrolled {
    pub host_id: Uuid,
    pub name: String,
    pub cluster: Option<String>,
    pub nodes: Vec<String>,
}
