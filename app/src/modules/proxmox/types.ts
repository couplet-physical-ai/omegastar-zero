// Wire types for /api/v1/proxmox, as the module contract defines them.

export type NodeStatus = "online" | "offline" | "unknown";

export interface PveNode {
  /** `<cluster>/<node>` */
  id: string;
  host_id: string;
  cluster: string;
  name: string;
  status: NodeStatus;
  uptime_s: number;
  /** 0..1 */
  cpu: number;
  cpus: number;
  /** 1, 5 and 15 minute load averages */
  load: number[];
  mem_used: number;
  mem_total: number;
  swap_used: number;
  swap_total: number;
  rootfs_used: number;
  rootfs_total: number;
  net_in_bps: number;
  net_out_bps: number;
  pve_version: string;
  kernel: string;
  updates_pending: number;
  guests_running: number;
  guests_total: number;
  last_seen: string;
}

export interface Cluster {
  id: string;
  name: string;
  quorate: boolean;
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
  updated_at: string;
}

export type GuestType = "qemu" | "lxc";

export interface Guest {
  /** `<cluster>/<vmid>` */
  id: string;
  vmid: number;
  name: string;
  type: GuestType;
  node: string;
  status: string;
  cpu: number;
  cpus: number;
  mem_used: number;
  mem_total: number;
  disk_used: number;
  disk_total: number;
  net_in_bps: number;
  net_out_bps: number;
  uptime_s: number;
  tags: string[];
}

export interface Storage {
  id: string;
  node: string;
  name: string;
  type: string;
  shared: boolean;
  used: number;
  total: number;
  content: string[];
}

export interface Disk {
  devpath: string;
  model?: string;
  serial?: string;
  type?: string;
  size: number;
  health?: string;
  /** Percent of life left, as Proxmox reports it; null when the disk does not say. */
  wearout?: number | null;
  used?: string;
}

export interface ZfsPool {
  name: string;
  health: string;
  size: number;
  alloc: number;
  free: number;
  frag?: number;
  dedup?: number;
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
  node: string;
  type: string;
  id: string;
  user: string;
  status: string;
  ok: boolean;
  starttime: number;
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
  fingerprint: string | null;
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
