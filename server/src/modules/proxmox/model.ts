// Request and answer bodies of the `proxmox.*` operations.
// Ids: a cluster is its name, or the node's name for a standalone host; a node is `<cluster>/<node>`,
// a guest `<cluster>/<vmid>` and a storage `<cluster>/<node>/<storage>`.
// Every `node` field holds a node id.
//
// Uuids are strings and timestamps are chrono-formatted RFC 3339 strings, as on the wire.

import { z } from "zod";

import { bool, f64, f64Num, serde, string, u32 } from "../../core/index.ts";

export type NodeStatus = "online" | "offline" | "unknown";

/** A Proxmox VE node. */
export interface Node {
  id: string;
  host_id: string;
  cluster: string;
  name: string;
  status: NodeStatus;
  uptime_s: bigint | null;
  /** Share of all CPUs in use, 0 to 1. */
  cpu: number | null;
  cpus: number | null;
  /** Load averages over 1, 5 and 15 minutes. */
  load: number[] | null;
  mem_used: bigint | null;
  mem_total: bigint | null;
  swap_used: bigint | null;
  swap_total: bigint | null;
  rootfs_used: bigint | null;
  rootfs_total: bigint | null;
  /** Bytes per second, averaged over the last minute. */
  net_in_bps: number | null;
  net_out_bps: number | null;
  pve_version: string | null;
  kernel: string | null;
  /** Packages with an update; null until the first check, which runs every 30 minutes. */
  updates_pending: number | null;
  guests_running: number;
  guests_total: number;
  /** When the node last answered. */
  last_seen: string | null;
}

export type GuestType = "qemu" | "lxc";

export function guestTypeAsStr(kind: GuestType): "qemu" | "lxc" {
  switch (kind) {
    case "qemu":
      return "qemu";
    case "lxc":
      return "lxc";
  }
}

/** A virtual machine or container. Templates are left out. */
export interface Guest {
  id: string;
  vmid: number;
  name: string;
  type: GuestType;
  node: string;
  /** `running`, `stopped`, `paused` and the other states Proxmox reports. */
  status: string;
  /** Share of the guest's own CPUs in use, 0 to 1. */
  cpu: number | null;
  cpus: number | null;
  mem_used: bigint | null;
  mem_total: bigint | null;
  disk_used: bigint | null;
  disk_total: bigint | null;
  net_in_bps: number | null;
  net_out_bps: number | null;
  uptime_s: bigint | null;
  tags: string[];
}

/** A storage as one node sees it. Shared storage shows once per node. */
export interface Storage {
  id: string;
  node: string;
  name: string;
  /** The storage plugin: `dir`, `lvmthin`, `zfspool`, `nfs`, `rbd` and so on. */
  type: string;
  shared: boolean;
  used: bigint | null;
  total: bigint | null;
  content: string[];
}

/** A disk with its SMART verdict. */
export interface Disk {
  node: string;
  devpath: string;
  model: string | null;
  serial: string | null;
  /** `ssd`, `hdd`, `nvme`, `usb` or `unknown`. */
  type: string | null;
  size: bigint | null;
  /** `PASSED` or `OK` when SMART is happy, `FAILED` when not, `UNKNOWN` without SMART. */
  health: string | null;
  /** Percent of rated life left, for SSDs that report it. */
  wearout: number | null;
  /** What uses the disk: `LVM`, `ZFS`, `partitions`, `mounted` and so on. */
  used: string | null;
}

/** A ZFS pool. */
export interface Pool {
  node: string;
  name: string;
  /** `ONLINE`, `DEGRADED`, `FAULTED`, `OFFLINE`, `UNAVAIL` or `REMOVED`. */
  health: string | null;
  size: bigint | null;
  alloc: bigint | null;
  free: bigint | null;
  /** Fragmentation in percent. */
  frag: bigint | null;
}

/** One line of the HA manager's status. */
export interface HaItem {
  id: string;
  /** `quorum`, `master`, `lrm`, `service` or `fencing`. */
  type: string | null;
  node: string | null;
  sid: string | null;
  status: string | null;
  state: string | null;
}

/**
 * A node with what runs on it and its health extras. The node's fields are flattened in (serde `flatten`):
 * build it with the node's keys first, then `guests`, `storage`, `disks`, `zfs` and `ha`, in that order.
 */
export interface NodeDetail extends Node {
  guests: Guest[];
  storage: Storage[];
  disks: Disk[];
  zfs: Pool[];
  /** The cluster's HA status lines about this node, with the quorum and master lines. */
  ha: HaItem[];
}

export interface ClusterSummary {
  id: string;
  host_id: string;
  name: string;
  /** A host enrolled on its own, not in a Proxmox cluster. */
  standalone: boolean;
  /** Null while the host does not answer. */
  quorate: boolean | null;
  nodes_total: number;
  nodes_online: number;
}

export interface Totals {
  /** CPUs in use, in CPUs. */
  cpu_used: number;
  cpu_total: number;
  mem_used: bigint;
  mem_total: bigint;
  /** Storage, with shared storage counted once per cluster. */
  disk_used: bigint;
  disk_total: bigint;
  guests_running: number;
  guests_total: number;
}

/** `Totals::default()`. */
export function totalsDefault(): Totals {
  return {
    cpu_used: 0,
    cpu_total: 0,
    mem_used: 0n,
    mem_total: 0n,
    disk_used: 0n,
    disk_total: 0n,
    guests_running: 0,
    guests_total: 0,
  };
}

/** Everything at a glance; also the first `snapshot` event of `proxmox.events`. */
export interface Overview {
  clusters: ClusterSummary[];
  nodes: Node[];
  totals: Totals;
  alerts: Alert[];
  /** When the last poll ended; null before the first. */
  updated_at: string | null;
}

/** Ordered as in Rust (`Warning < Critical`); compare with {@link severityRank}. */
export type Severity = "warning" | "critical";

/** The `Ord` position of a severity: warning 0, critical 1. */
export function severityRank(severity: Severity): number {
  return severity === "warning" ? 0 : 1;
}

/** Ordered as declared (`Ord`), which is the order of {@link alertKindAll}. */
export type AlertKind =
  | "node_offline"
  | "cpu_high"
  | "mem_high"
  | "storage_full"
  | "disk_failing"
  | "zfs_degraded"
  | "backup_failed"
  | "quorum_lost"
  | "host_unreachable";

/** `AlertKind::ALL` in declaration order, which is also `Ord` order. */
export const alertKindAll: readonly AlertKind[] = [
  "node_offline",
  "cpu_high",
  "mem_high",
  "storage_full",
  "disk_failing",
  "zfs_degraded",
  "backup_failed",
  "quorum_lost",
  "host_unreachable",
];

export function alertKindAsStr(kind: AlertKind): string {
  return kind;
}

export function alertKindParse(text: string): AlertKind | null {
  return alertKindAll.find((kind) => alertKindAsStr(kind) === text) ?? null;
}

/** The `Ord` position of an alert kind. */
export function alertKindRank(kind: AlertKind): number {
  return alertKindAll.indexOf(kind);
}

/**
 * Something wrong now. `target` is `node:<id>`, `guest:<id>`, `storage:<id>`, `disk:<node id>:<devpath>`,
 * `pool:<node id>/<pool>`, `cluster:<id>` or `host:<host id>`.
 */
export interface Alert {
  /** `<kind>:<target>`. */
  id: string;
  severity: Severity;
  kind: AlertKind;
  target: string;
  message: string;
  since: string;
}

/** The `alert_cleared` event. */
export interface AlertCleared {
  id: string;
}

export type Timeframe = "hour" | "day" | "week" | "month" | "year";

export function timeframeAsStr(timeframe: Timeframe): string {
  return timeframe;
}

export type Consolidation = "AVERAGE" | "MAX";

/** `Consolidation::default()`. */
export function consolidationDefault(): Consolidation {
  return "AVERAGE";
}

export function consolidationAsStr(cf: Consolidation): string {
  return cf;
}

const TIMEFRAMES = ["hour", "day", "week", "month", "year"] as const;
const CONSOLIDATIONS = ["AVERAGE", "MAX"] as const;
const GUEST_TYPES = ["qemu", "lxc"] as const;

/** Query of `proxmox.history`. */
export interface HistoryParams {
  /** `node:<id>`, `guest:<id>` or `storage:<id>`. */
  target: string;
  /** Default `hour`. */
  timeframe?: Timeframe | null;
  /** Default `AVERAGE`. */
  cf?: Consolidation | null;
}

/**
 * Points of one target's history, all of the same length as `time`; `null` marks a gap.
 * The optional series are left out of the JSON when absent (`skip_serializing_if = "Option::is_none"`):
 * leave the key out (or `undefined`), never `null`.
 */
export interface Series {
  /** Unix seconds; use `bigint` above 2^53 because numbers cannot represent every `i64` exactly. */
  time: (number | bigint)[];
  cpu?: (number | null)[];
  mem_used?: (number | null)[];
  mem_total?: (number | null)[];
  /** Bytes per second. */
  net_in?: (number | null)[];
  net_out?: (number | null)[];
  /** Bytes per second. */
  disk_read?: (number | null)[];
  disk_write?: (number | null)[];
  loadavg?: (number | null)[];
  /** Share of CPU time waiting on IO, 0 to 1. */
  iowait?: (number | null)[];
  /** Storage bytes. */
  used?: (number | null)[];
  total?: (number | null)[];
}

/** `Series::default()`. */
export function seriesDefault(): Series {
  return { time: [] };
}

export interface History {
  target: string;
  timeframe: Timeframe;
  /** Seconds between points; a `bigint` only past 2^53. */
  step_s: number | bigint;
  series: Series;
}

/** Query of `proxmox.guest_list`. */
export interface GuestParams {
  /** A node id. */
  node?: string | null;
  type?: GuestType | null;
  /** `running`, `stopped` and so on. */
  status?: string | null;
  /** Part of the name, the vmid or a tag. */
  q?: string | null;
}

/** Query of `proxmox.task_list`. */
export interface TaskParams {
  /** A node id; without it, the recent tasks of every cluster. */
  node?: string | null;
  /** 1 to 500, default 50. */
  limit?: number | null;
  /** Only tasks that failed. */
  errors?: boolean | null;
}

/** A Proxmox task, such as a backup, a migration or a start. */
export interface Task {
  upid: string;
  node: string;
  /** `vzdump`, `qmstart`, `qmigrate`, `vzcreate` and the other task types. */
  type: string;
  /** The guest or object it worked on, often a vmid. */
  id: string;
  user: string;
  /** `OK`, the error, `WARNINGS: <n>`, or `running`. */
  status: string;
  /** Whether it ended well or still runs. */
  ok: boolean;
  starttime: bigint | null;
  endtime: bigint | null;
}

/** Query of `proxmox.journal`. */
export interface JournalParams {
  /** A node id; without it, the cluster log of every cluster. */
  node?: string | null;
  /** 1 to 5000, default 200. */
  lines?: number | null;
}

export interface Lines {
  lines: string[];
}

export interface Thresholds {
  /** Node CPU share, 0 to 1. */
  cpu: number;
  /** Node memory share, 0 to 1. */
  mem: number;
  /** Storage share, 0 to 1. */
  storage: number;
  /** How long a threshold must be crossed before it alerts, in seconds. */
  sustain_s: number;
}

export interface Settings {
  /** Seconds between polls, 2 to 300. */
  poll_s: number;
  thresholds: Thresholds;
  /** Whether alerts notify the people holding `proxmox:admin`. */
  notify: boolean;
}

/** `Settings::default()`. */
export function settingsDefault(): Settings {
  return {
    poll_s: 5,
    thresholds: { cpu: 0.9, mem: 0.9, storage: 0.85, sustain_s: 300 },
    notify: true,
  };
}

export type HostStatus = "ok" | "unreachable" | "pending";

/** An enrolled cluster or standalone host. The token secret never leaves the server. */
export interface Host {
  id: string;
  /** The cluster's name, or the node's name for a standalone host; the prefix of its ids. */
  name: string;
  url: string;
  /** The Proxmox cluster name; null for a standalone host. */
  cluster: string | null;
  nodes: string[];
  token_id: string;
  /** SHA-256 of the pinned certificate, lowercase hex; null when the host has a trusted certificate. */
  fingerprint: string | null;
  status: HostStatus;
  last_error: string | null;
  added_by: string | null;
  added_at: string;
  last_seen: string | null;
}

/** Body of `proxmox.host_add`. */
export interface HostAdd {
  /** `https://<host>:8006`; a bare host gets port 8006. */
  url: string;
  /** `omz@pve!omz`. */
  token_id: string;
  token_secret: string;
  /**
   * The certificate's SHA-256 as `pvenode cert info` prints it.
   * Without it, a certificate the system does not trust is pinned as first seen.
   */
  fingerprint?: string | null;
}

/** What `host_test` found. */
export interface HostTest {
  ok: boolean;
  /** The Proxmox VE version, such as `8.3.0`. */
  version: string | null;
  cluster: string | null;
  nodes: string[];
  /** `host_unreachable`, `fingerprint_mismatch`, `token_invalid` or `pve_error`. */
  error_code: string | null;
  error: string | null;
}

/** Where the nodes reach this server, for `proxmox.enroll_code`. */
export interface EnrollCodeParams {
  /**
   * The server's address as the Proxmox nodes see it, such as `10.0.0.5` or `omz.lan:7443`;
   * the server's port when it names none. Without it, the domain or the address this request came to.
   */
  address?: string | null;
}

/** A one-time code and the command that enrolls a host with it. */
export interface EnrollCode {
  code: string;
  expires_at: string;
  /** Run as root on a Proxmox VE node. */
  command: string;
}

/** A node's certificate, as the enroll script reads it from `/etc/pve/nodes/<node>/`. */
export interface NodeCert {
  name: string;
  fingerprint: string;
}

/** What `enroll.sh` sends. */
export interface EnrollRequest {
  code: string;
  /** Where the daemon reaches the node; without it, the address the request came from. */
  url?: string | null;
  token_id: string;
  token_secret: string;
  fingerprint: string;
  node: string;
  /** Empty or absent for a standalone host. */
  cluster?: string | null;
  /** Every node's certificate, so the daemon can fall back to another node. */
  nodes: NodeCert[];
}

export interface Enrolled {
  host_id: string;
  name: string;
  cluster: string | null;
  nodes: string[];
}

// Core's serde layer (`jsonBody`, `queryParams`) reads inbound bodies and query strings as serde `Deserialize` types.
// `deny_unknown_fields` maps to `.strict()`. `Option<T>` maps to `.nullish()`, so missing keys and null become `undefined`.
// `#[serde(default)]` maps to `serde(T, { default: true })`.
//
// Query strings use serde_urlencoded and ignore unknown keys.
// `.describe()` carries Rust doc comments into the OpenAPI document. `openapi.ts` names embedded schemas with `named`.
// These settings do not change validation.

export const TimeframeSchema = serde(z.enum(TIMEFRAMES), { name: "Timeframe" });
export const ConsolidationSchema = serde(z.enum(CONSOLIDATIONS), { name: "Consolidation" });
export const GuestTypeSchema = serde(z.enum(GUEST_TYPES), { name: "GuestType" });

export const ThresholdsSchema = serde(
  z.strictObject({
    cpu: f64Num().describe("Node CPU share, 0 to 1."),
    mem: f64Num().describe("Node memory share, 0 to 1."),
    storage: f64Num().describe("Storage share, 0 to 1."),
    sustain_s: u32().describe("How long a threshold must be crossed before it alerts, in seconds."),
  }),
  { name: "Thresholds" },
);

export const SettingsSchema = serde(
  z.strictObject({
    poll_s: u32().describe("Seconds between polls, 2 to 300."),
    thresholds: ThresholdsSchema,
    notify: bool().describe("Whether alerts notify the people holding `proxmox:admin`."),
  }),
  { name: "Settings" },
);

export const HostAddSchema = serde(
  z.strictObject({
    url: string().describe("`https://<host>:8006`; a bare host gets port 8006."),
    token_id: string().describe("`omz@pve!omz`."),
    token_secret: string(),
    fingerprint: string()
      .nullish()
      .describe(
        "The certificate's SHA-256 as `pvenode cert info` prints it.\n" +
          "Without it, a certificate the system does not trust is pinned as first seen.",
      ),
  }),
  { name: "HostAdd" },
);

export const NodeCertSchema = serde(
  z
    .strictObject({
      name: string(),
      fingerprint: string(),
    })
    .describe("A node's certificate, as the enroll script reads it from `/etc/pve/nodes/<node>/`."),
  { name: "NodeCert" },
);

export const EnrollRequestSchema = serde(
  z
    .strictObject({
      code: string(),
      url: string()
        .nullish()
        .describe("Where the daemon reaches the node; without it, the address the request came from."),
      token_id: string(),
      token_secret: string(),
      fingerprint: string(),
      node: string(),
      cluster: string().nullish().describe("Empty or absent for a standalone host."),
      nodes: serde(z.array(NodeCertSchema), { default: true }).describe(
        "Every node's certificate, so the daemon can fall back to another node.",
      ),
    })
    .describe("What `enroll.sh` sends."),
  { name: "EnrollRequest" },
);

export const GuestParamsSchema = serde(
  z.object({
    node: string().nullish().describe("A node id."),
    type: GuestTypeSchema.nullish(),
    status: string().nullish().describe("`running`, `stopped` and so on."),
    q: string().nullish().describe("Part of the name, the vmid or a tag."),
  }),
  { name: "GuestParams" },
);

export const HistoryParamsSchema = serde(
  z.object({
    target: string().describe("`node:<id>`, `guest:<id>` or `storage:<id>`."),
    timeframe: TimeframeSchema.describe("Default `hour`.").nullish(),
    cf: ConsolidationSchema.describe("Default `AVERAGE`.").nullish(),
  }),
  { name: "HistoryParams" },
);

export const TaskParamsSchema = serde(
  z.object({
    node: string().nullish().describe("A node id; without it, the recent tasks of every cluster."),
    limit: u32().nullish().describe("1 to 500, default 50."),
    errors: bool().nullish().describe("Only tasks that failed."),
  }),
  { name: "TaskParams" },
);

export const JournalParamsSchema = serde(
  z.object({
    node: string().nullish().describe("A node id; without it, the cluster log of every cluster."),
    lines: u32().nullish().describe("1 to 5000, default 200."),
  }),
  { name: "JournalParams" },
);

export const EnrollCodeParamsSchema = serde(
  z.object({
    address: string()
      .nullish()
      .describe(
        "The server's address as the Proxmox nodes see it, such as `10.0.0.5` or `omz.lan:7443`;\n" +
          "the server's port when it names none. Without it, the domain or the address this request came to.",
      ),
  }),
  { name: "EnrollCodeParams" },
);

// Wire forms: every field Rust typed `f64` goes through core's `f64`, so `1000.0` serializes as serde_json writes
// it. Build the in-memory values with plain numbers and serialize with these, keeping serde's key order.

/** A value ready for `JSON.stringify` / `c.json`. */
export type Wire = unknown;

function float(n: number): Wire {
  return typeof n === "number" ? f64(n) : n;
}

/** An `i64` that may be a `bigint`, written exactly (`JSON.stringify` cannot write a `bigint`). */
function integer(n: number | bigint): Wire {
  return typeof n === "bigint" ? JSON.rawJSON(n.toString()) : n;
}

function floatOrNull(n: number | null | undefined): Wire {
  return n === null || n === undefined ? null : float(n);
}

function floats(list: (number | null)[]): Wire[] {
  return list.map(floatOrNull);
}

export function nodeWire(n: Node): Wire {
  return {
    id: n.id,
    host_id: n.host_id,
    cluster: n.cluster,
    name: n.name,
    status: n.status,
    uptime_s: n.uptime_s,
    cpu: floatOrNull(n.cpu),
    cpus: n.cpus,
    load: n.load === null ? null : n.load.map(float),
    mem_used: n.mem_used,
    mem_total: n.mem_total,
    swap_used: n.swap_used,
    swap_total: n.swap_total,
    rootfs_used: n.rootfs_used,
    rootfs_total: n.rootfs_total,
    net_in_bps: floatOrNull(n.net_in_bps),
    net_out_bps: floatOrNull(n.net_out_bps),
    pve_version: n.pve_version,
    kernel: n.kernel,
    updates_pending: n.updates_pending,
    guests_running: n.guests_running,
    guests_total: n.guests_total,
    last_seen: n.last_seen,
  };
}

export function guestWire(g: Guest): Wire {
  return {
    id: g.id,
    vmid: g.vmid,
    name: g.name,
    type: g.type,
    node: g.node,
    status: g.status,
    cpu: floatOrNull(g.cpu),
    cpus: g.cpus,
    mem_used: g.mem_used,
    mem_total: g.mem_total,
    disk_used: g.disk_used,
    disk_total: g.disk_total,
    net_in_bps: floatOrNull(g.net_in_bps),
    net_out_bps: floatOrNull(g.net_out_bps),
    uptime_s: g.uptime_s,
    tags: g.tags,
  };
}

export function storageWire(s: Storage): Wire {
  return {
    id: s.id,
    node: s.node,
    name: s.name,
    type: s.type,
    shared: s.shared,
    used: s.used,
    total: s.total,
    content: s.content,
  };
}

export function diskWire(d: Disk): Wire {
  return {
    node: d.node,
    devpath: d.devpath,
    model: d.model,
    serial: d.serial,
    type: d.type,
    size: d.size,
    health: d.health,
    wearout: d.wearout,
    used: d.used,
  };
}

export function poolWire(p: Pool): Wire {
  return {
    node: p.node,
    name: p.name,
    health: p.health,
    size: p.size,
    alloc: p.alloc,
    free: p.free,
    frag: p.frag,
  };
}

export function haItemWire(h: HaItem): Wire {
  return { id: h.id, type: h.type, node: h.node, sid: h.sid, status: h.status, state: h.state };
}

export function clusterSummaryWire(c: ClusterSummary): Wire {
  return {
    id: c.id,
    host_id: c.host_id,
    name: c.name,
    standalone: c.standalone,
    quorate: c.quorate,
    nodes_total: c.nodes_total,
    nodes_online: c.nodes_online,
  };
}

export function alertWire(a: Alert): Wire {
  return {
    id: a.id,
    severity: a.severity,
    kind: a.kind,
    target: a.target,
    message: a.message,
    since: a.since,
  };
}

export function totalsWire(t: Totals): Wire {
  return {
    cpu_used: float(t.cpu_used),
    cpu_total: t.cpu_total,
    mem_used: t.mem_used,
    mem_total: t.mem_total,
    disk_used: t.disk_used,
    disk_total: t.disk_total,
    guests_running: t.guests_running,
    guests_total: t.guests_total,
  };
}

export function overviewWire(o: Overview): Wire {
  return {
    clusters: o.clusters.map(clusterSummaryWire),
    nodes: o.nodes.map(nodeWire),
    totals: totalsWire(o.totals),
    alerts: o.alerts.map(alertWire),
    updated_at: o.updated_at,
  };
}

/** `NodeDetail` with the node's fields flattened first, as serde `flatten` writes them. */
export function nodeDetailWire(d: NodeDetail): Wire {
  return {
    ...(nodeWire(d) as object),
    guests: d.guests.map(guestWire),
    storage: d.storage.map(storageWire),
    disks: d.disks.map(diskWire),
    zfs: d.zfs.map(poolWire),
    ha: d.ha.map(haItemWire),
  };
}

/** The optional series in serde's field order. */
const SERIES_KEYS = [
  "cpu",
  "mem_used",
  "mem_total",
  "net_in",
  "net_out",
  "disk_read",
  "disk_write",
  "loadavg",
  "iowait",
  "used",
  "total",
] as const;

export function seriesWire(series: Series): Wire {
  const out: Record<string, Wire> = { time: series.time.map(integer) };
  for (const key of SERIES_KEYS) {
    const value = series[key];
    if (value === undefined || value === null) continue;
    out[key] = floats(value);
  }
  return out;
}

export function historyWire(history: History): Wire {
  return {
    target: history.target,
    timeframe: history.timeframe,
    step_s: integer(history.step_s),
    series: seriesWire(history.series),
  };
}

export function thresholdsWire(thresholds: Thresholds): Wire {
  return {
    cpu: float(thresholds.cpu),
    mem: float(thresholds.mem),
    storage: float(thresholds.storage),
    sustain_s: thresholds.sustain_s,
  };
}

export function settingsWire(settings: Settings): Wire {
  return { poll_s: settings.poll_s, thresholds: thresholdsWire(settings.thresholds), notify: settings.notify };
}
