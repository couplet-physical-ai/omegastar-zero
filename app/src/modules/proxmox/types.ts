// Wire types for /api/v1/proxmox, as the module contract defines them.

export type NodeStatus = "online" | "offline" | "unknown";

export interface PveNode {
  /** `<cluster>/<node>`; a standalone host is a cluster of one, `<node>/<node>`. */
  id: string;
  host_id: string;
  cluster: string;
  name: string;
  status: NodeStatus;
  /** Numbers are null while the node does not report them (offline, or not polled yet). */
  uptime_s: number | null;
  /** 0..1 */
  cpu: number | null;
  cpus: number | null;
  /** 1, 5 and 15 minute load averages */
  load: number[] | null;
  mem_used: number | null;
  mem_total: number | null;
  swap_used: number | null;
  swap_total: number | null;
  rootfs_used: number | null;
  rootfs_total: number | null;
  net_in_bps: number | null;
  net_out_bps: number | null;
  pve_version: string | null;
  kernel: string | null;
  updates_pending: number | null;
  guests_running: number;
  guests_total: number;
  last_seen: string | null;
}

export interface Cluster {
  id: string;
  host_id?: string;
  name: string;
  /** A standalone host: a cluster of one, named after its node. */
  standalone?: boolean;
  /** Null while the host does not answer. */
  quorate: boolean | null;
  nodes_total: number;
  nodes_online: number;
}

export interface Totals {
  cpu_used: number;
  cpu_total: number;
  mem_used: number;
  mem_total: number;
  disk_used: number;
  disk_total: number;
  guests_running: number;
  guests_total: number;
}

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

export interface Alert {
  id: string;
  severity: "warning" | "critical";
  kind: AlertKind;
  target: string;
  message: string;
  since: string;
}

export interface Overview {
  clusters: Cluster[];
  nodes: PveNode[];
  totals: Totals;
  alerts: Alert[];
  updated_at: string | null;
}

export type GuestType = "qemu" | "lxc";

export interface Guest {
  /** `<cluster>/<vmid>` */
  id: string;
  vmid: number;
  name: string;
  type: GuestType;
  /** The node id, `<cluster>/<node>`. */
  node: string;
  status: string;
  cpu: number | null;
  cpus: number | null;
  mem_used: number | null;
  mem_total: number | null;
  disk_used: number | null;
  disk_total: number | null;
  net_in_bps: number | null;
  net_out_bps: number | null;
  uptime_s: number | null;
  tags: string[];
}

export interface Storage {
  /** `<cluster>/<node>/<storage>` */
  id: string;
  /** The node id that sees it. Shared storage shows once per node. */
  node: string;
  name: string;
  type: string;
  shared: boolean;
  used: number | null;
  total: number | null;
  content: string[];
}

export interface Disk {
  node?: string;
  devpath: string;
  model?: string | null;
  serial?: string | null;
  type?: string | null;
  size?: number | null;
  /** `PASSED` or `OK`, `FAILED`, `UNKNOWN` without SMART. */
  health?: string | null;
  /** Percent of rated life LEFT (100 is new), for SSDs that report it. */
  wearout?: number | null;
  used?: string | null;
}

export interface ZfsPool {
  node?: string;
  name: string;
  health?: string | null;
  size?: number | null;
  alloc?: number | null;
  free?: number | null;
  frag?: number | null;
  dedup?: number | null;
}

export interface HaEntry {
  id?: string;
  sid?: string;
  type?: string;
  node?: string;
  state?: string;
  status?: string;
}

export interface NodeDetail extends PveNode {
  guests: Guest[];
  storage: Storage[];
  disks: Disk[];
  zfs: ZfsPool[];
  ha: HaEntry[];
}

export type Timeframe = "hour" | "day" | "week" | "month" | "year";
export const TIMEFRAMES: readonly Timeframe[] = ["hour", "day", "week", "month", "year"];

export type SeriesName =
  | "cpu"
  | "mem_used"
  | "mem_total"
  | "net_in"
  | "net_out"
  | "disk_read"
  | "disk_write"
  | "loadavg"
  | "iowait"
  | "used"
  | "total";

export interface History {
  target: string;
  timeframe: Timeframe;
  step_s: number;
  series: { time: number[] } & Partial<Record<SeriesName, Array<number | null>>>;
}

export interface PveTask {
  upid: string;
  /** The node id, `<cluster>/<node>`. */
  node: string;
  type: string;
  id: string;
  user: string;
  status: string;
  ok: boolean;
  starttime: number | null;
  endtime: number | null;
}

export interface Lines {
  lines: string[];
}

export interface Thresholds {
  cpu: number;
  mem: number;
  storage: number;
  sustain_s: number;
}

export interface PveSettings {
  poll_s: number;
  thresholds: Thresholds;
  notify: boolean;
}

export interface Host {
  id: string;
  name: string;
  url: string;
  cluster: string | null;
  nodes: string[];
  token_id?: string;
  fingerprint: string | null;
  /** `ok`, `unreachable` or `pending` */
  status: string;
  last_error: string | null;
  added_by: string | null;
  added_at: string;
  last_seen: string | null;
}

export interface HostAdd {
  url: string;
  token_id: string;
  token_secret: string;
  fingerprint?: string;
}

/** What `POST /hosts/{id}/test` answers; it changes nothing. */
export interface HostTest {
  ok: boolean;
  version?: string | null;
  cluster?: string | null;
  nodes?: string[];
  error_code?: string | null;
  error?: string | null;
}

export interface EnrollCode {
  code: string;
  expires_at: string;
  command: string;
}

/** What `GET /events` sends, by SSE event name. */
export type LiveEvent =
  | { type: "snapshot"; data: Overview }
  | { type: "node"; data: PveNode }
  | { type: "guest"; data: Guest }
  | { type: "alert"; data: Alert }
  | { type: "alert_cleared"; data: { id: string } };
