import type { Alert, AlertKind, Guest, NodeStatus, Timeframe } from "./types";
import type { Tone } from "../../ui";

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/** A byte count in binary units with three significant digits: `512 MiB`, `1.82 TiB`. */
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–";
  let n = Math.abs(value);
  let unit = 0;
  while (n >= 1024 && unit < UNITS.length - 1) {
    n /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || n >= 100 ? 0 : n >= 10 ? 1 : 2;
  return `${value < 0 ? "-" : ""}${n.toFixed(digits)} ${UNITS[unit]}`;
}

/** Bytes per second, in the same units. */
export const rate = (value: number | null | undefined): string => (value === null || value === undefined ? "–" : `${bytes(value)}/s`);

/** A 0..1 fraction as a whole percent; below 1% keeps one decimal so idle is not 0%. */
export function pct(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return "–";
  const p = fraction * 100;
  if (p > 0 && p < 1) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

/** used / total clamped to 0..1, or null when either is unknown or the total is zero. */
export const ratio = (used: number | null | undefined, total: number | null | undefined): number | null =>
  used === null || used === undefined || !total || total <= 0 ? null : Math.min(1, Math.max(0, used / total));

/** A number for sorting: unknown sorts below everything. */
export const known = (value: number | null | undefined): number => (value === null || value === undefined || !Number.isFinite(value) ? -1 : value);

/** `PVE 8.4.1` from `pve-manager/8.4.1/…`. */
export const pveVersion = (version: string | null | undefined): string => (version ? `PVE ${version.replace(/^pve-manager\//, "").split("/")[0]}` : "PVE");

/** An uptime in its two largest units: `41d 6h`, `3h 12m`, `8m`. */
export function uptime(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "–";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

/** How long ago `iso` (or unix seconds) was, in words. */
export function ago(when: string | number | null | undefined, now = Date.now()): string {
  if (when === null || when === undefined || when === "") return "never";
  const ms = typeof when === "number" ? when * 1000 : Date.parse(when);
  if (!Number.isFinite(ms)) return "–";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });

/** A unix-seconds stamp as a short local date and time: `Dec 16, 1:10 PM`. */
export const stamp = (unix: number): string => {
  const date = new Date(unix * 1000);
  return `${dayFmt.format(date)}, ${timeFmt.format(date)}`;
};

/** Axis tick text for a timeframe: times for an hour or a day, dates beyond. */
export function tick(date: Date, timeframe: Timeframe): string {
  if (timeframe === "hour" || timeframe === "day") return timeFmt.format(date);
  if (timeframe === "year") return monthFmt.format(date);
  return dayFmt.format(date);
}

export const TIMEFRAME_LABEL: Record<Timeframe, string> = {
  hour: "Hour",
  day: "Day",
  week: "Week",
  month: "Month",
  year: "Year",
};

export const TIMEFRAME_SPAN: Record<Timeframe, string> = {
  hour: "the last hour",
  day: "the last 24 hours",
  week: "the last 7 days",
  month: "the last 30 days",
  year: "the last year",
};

export const statusTone = (status: NodeStatus | string): Tone =>
  status === "online" || status === "running" ? "ok" : status === "offline" || status === "stopped" ? "neutral" : "warn";

export const statusWord = (status: string): string => (status ? status[0]?.toUpperCase() + status.slice(1) : "Unknown");

export const alertTone = (alert: Pick<Alert, "severity">): Tone => (alert.severity === "critical" ? "error" : "warn");

export const ALERT_LABEL: Record<AlertKind, string> = {
  node_offline: "Node offline",
  cpu_high: "CPU high",
  mem_high: "Memory high",
  storage_full: "Storage filling",
  disk_failing: "Disk failing",
  zfs_degraded: "ZFS degraded",
  backup_failed: "Backup failed",
  quorum_lost: "Quorum lost",
  host_unreachable: "Host unreachable",
};

/** The level a usage fraction sits at against its alert threshold: under, near (within 10 points) or over. */
export function level(fraction: number, threshold: number): "ok" | "near" | "over" {
  if (fraction >= threshold) return "over";
  if (fraction >= threshold - 0.1) return "near";
  return "ok";
}

/** The task's type in words, for the common Proxmox worker types. */
const TASK_WORDS: Record<string, string> = {
  vzdump: "Backup",
  qmstart: "Start VM",
  qmstop: "Stop VM",
  qmshutdown: "Shut down VM",
  qmreboot: "Reboot VM",
  qmreset: "Reset VM",
  qmpause: "Pause VM",
  qmresume: "Resume VM",
  qmsuspend: "Hibernate VM",
  qmdestroy: "Delete VM",
  qmigrate: "Migrate VM",
  qmclone: "Clone VM",
  qmsnapshot: "Snapshot VM",
  vzstart: "Start CT",
  vzstop: "Stop CT",
  vzshutdown: "Shut down CT",
  vzreboot: "Reboot CT",
  vzsuspend: "Suspend CT",
  vzresume: "Resume CT",
  vzdestroy: "Delete CT",
  vzmigrate: "Migrate CT",
  vzcreate: "Create CT",
  qmcreate: "Create VM",
  aptupdate: "Update package lists",
  imgcopy: "Copy image",
  zfsscrub: "ZFS scrub",
  startall: "Start all guests",
  stopall: "Stop all guests",
  srvreload: "Reload service",
  srvrestart: "Restart service",
  vncproxy: "Console",
  spiceproxy: "Console",
};

export const taskWord = (type: string): string => TASK_WORDS[type] ?? type;

/** The node's name from a `<cluster>/<node>` id; a bare name stays as it is. */
export const nodeName = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

/** The node id for `name` in `cluster`. */
export const nodeId = (cluster: string, name: string): string => `${cluster}/${name}`;

/** The guest's node id; older answers named only the node. */
export const guestNodeId = (guest: Pick<Guest, "id" | "node">): string =>
  guest.node.includes("/") ? guest.node : `${guest.id.slice(0, guest.id.lastIndexOf("/"))}/${guest.node}`;
/** `prod / pve-1`, or just `pve-3` for a standalone host. */
export const nodeLabel = (id: string): string => {
  const name = nodeName(id);
  const cluster = id.slice(0, id.lastIndexOf("/"));
  return !cluster || cluster === name ? name : `${cluster} / ${name}`;
};
