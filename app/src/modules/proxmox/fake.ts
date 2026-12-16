// An in-memory Proxmox module API that follows the module contract (/api/v1/proxmox).
// The module's tests and the screenshot mock server use it; the app itself never imports it.
import type {
  Alert,
  Cluster,
  Disk,
  EnrollCode,
  Guest,
  History,
  Host,
  LiveEvent,
  NodeDetail,
  Overview,
  PveNode,
  PveSettings,
  PveTask,
  Storage,
  Timeframe,
  ZfsPool,
} from "./types";

export interface FakeAnswer {
  status: number;
  body?: unknown;
}

export interface FakePve {
  handle: (method: string, path: string, query: URLSearchParams, body: unknown) => FakeAnswer;
  /** Moves the live numbers one poll forward and returns what the stream would send. */
  tick: () => LiveEvent[];
  /** The `snapshot` event a new stream starts with. */
  snapshot: () => LiveEvent;
  /** Runs the enroll script's side: the host behind `code` joins. Returns the new host, or null. */
  enroll: (code?: string) => Host | null;
  calls: Array<{ method: string; path: string; body: unknown }>;
  /** Unix seconds the fake treats as now. */
  now: number;
}

export type FakeMode = "on" | "empty";

const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

/** Mulberry32: a small seeded generator, so every run draws the same fleet. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const fail = (status: number, code: string, message: string): FakeAnswer => ({ status, body: { error: { code, message, hint: "" } } });
const ok = (body: unknown, status = 200): FakeAnswer => ({ status, body });

interface NodeSeed {
  cluster: string;
  name: string;
  cpus: number;
  memGiB: number;
  guests: number;
  cpu: number;
  mem: number;
  status?: PveNode["status"];
  updates: number;
  uptimeDays: number;
  rootfsUsed: number;
}

const FLEET: NodeSeed[] = [
  { cluster: "prod", name: "pve-prod-01", cpus: 64, memGiB: 512, guests: 182, cpu: 0.42, mem: 0.71, updates: 0, uptimeDays: 41, rootfsUsed: 0.31 },
  { cluster: "prod", name: "pve-prod-02", cpus: 64, memGiB: 512, guests: 176, cpu: 0.37, mem: 0.66, updates: 0, uptimeDays: 41, rootfsUsed: 0.28 },
  { cluster: "prod", name: "pve-prod-03", cpus: 64, memGiB: 512, guests: 190, cpu: 0.51, mem: 0.79, updates: 3, uptimeDays: 12, rootfsUsed: 0.34 },
  { cluster: "prod", name: "pve-prod-04", cpus: 64, memGiB: 512, guests: 201, cpu: 0.93, mem: 0.88, updates: 3, uptimeDays: 12, rootfsUsed: 0.36 },
  { cluster: "prod", name: "pve-prod-05", cpus: 48, memGiB: 384, guests: 158, cpu: 0.29, mem: 0.62, updates: 0, uptimeDays: 88, rootfsUsed: 0.52 },
  { cluster: "prod", name: "pve-prod-06", cpus: 48, memGiB: 384, guests: 121, cpu: 0.18, mem: 0.47, updates: 14, uptimeDays: 88, rootfsUsed: 0.22 },
  { cluster: "lab", name: "lab-01", cpus: 16, memGiB: 128, guests: 74, cpu: 0.22, mem: 0.58, updates: 27, uptimeDays: 6, rootfsUsed: 0.41 },
  { cluster: "lab", name: "lab-02", cpus: 16, memGiB: 128, guests: 69, cpu: 0.31, mem: 0.64, updates: 27, uptimeDays: 6, rootfsUsed: 0.39 },
  { cluster: "lab", name: "lab-03", cpus: 16, memGiB: 128, guests: 41, cpu: 0, mem: 0, status: "offline", updates: 27, uptimeDays: 0, rootfsUsed: 0.4 },
  { cluster: "edge-gw", name: "edge-gw", cpus: 8, memGiB: 32, guests: 9, cpu: 0.12, mem: 0.44, updates: 5, uptimeDays: 203, rootfsUsed: 0.61 },
  { cluster: "backup-01", name: "backup-01", cpus: 12, memGiB: 64, guests: 6, cpu: 0.08, mem: 0.35, updates: 0, uptimeDays: 19, rootfsUsed: 0.18 },
];

const ROLES: Array<[string, GuestTypeSeed, string[]]> = [
  ["web", "lxc", ["web", "prod"]],
  ["api", "qemu", ["prod"]],
  ["db-pg", "qemu", ["db", "prod"]],
  ["k8s-worker", "qemu", ["k8s"]],
  ["k8s-cp", "qemu", ["k8s"]],
  ["ci-runner", "lxc", ["ci"]],
  ["cache-redis", "lxc", ["db"]],
  ["minio", "qemu", ["storage"]],
  ["queue", "lxc", ["prod"]],
  ["build", "qemu", ["ci"]],
  ["dev", "lxc", ["dev"]],
  ["win-ad", "qemu", ["windows"]],
  ["mail", "lxc", []],
  ["grafana", "lxc", ["monitoring"]],
  ["vpn", "lxc", ["net"]],
];
type GuestTypeSeed = "qemu" | "lxc";

const DEFAULT_SETTINGS: PveSettings = { poll_s: 5, thresholds: { cpu: 0.9, mem: 0.9, storage: 0.85, sustain_s: 300 }, notify: true };

const iso = (unix: number) => new Date(unix * 1000).toISOString();
const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
const wave = (t: number, phase: number) => Math.sin(((t % 86400) / 86400) * Math.PI * 2 + phase);

const STEP: Record<Timeframe, number> = { hour: 60, day: 1800, week: 10800, month: 43200, year: 604800 };
const POINTS = 70;

/** The fake keeps every number filled in; the wire types allow nulls for what a host does not report. */
type Dense<T> = { [K in keyof T]-?: NonNullable<T[K]> };
type FakeNode = Dense<PveNode>;
type FakeGuest = Dense<Guest>;
type FakeStorage = Dense<Storage>;
type FakeTask = Omit<PveTask, "starttime"> & { starttime: number };

function taskLog(task: FakeTask): string[] {
  if (task.type === "vzdump") {
    const lines = [
      `INFO: starting new backup job: vzdump --storage nfs-backup --mode snapshot --compress zstd --all 1 --mailnotification failure`,
      `INFO: Starting Backup of VM 201 (qemu)`,
      `INFO: Backup started at ${new Date(task.starttime * 1000).toISOString().replace("T", " ").slice(0, 19)}`,
      `INFO: status = running`,
      `INFO: include disk 'scsi0' 'local-zfs:vm-201-disk-0' 64G`,
      `INFO: creating vzdump archive '/mnt/pve/nfs-backup/dump/vzdump-qemu-201.vma.zst'`,
      `INFO: transferred 64.00 GiB in 212 seconds (309.1 MiB/s)`,
      `INFO: Finished Backup of VM 201 (00:03:35)`,
    ];
    if (!task.ok) {
      lines.push(`INFO: Starting Backup of VM 214 (qemu)`, `ERROR: Backup of VM 214 failed - unable to open file '/mnt/pve/nfs-backup/dump/vzdump-qemu-214.tmp' - Stale file handle`);
      lines.push(`INFO: Backup job finished with errors`, `TASK ERROR: job errors`);
    } else lines.push(`INFO: Backup job finished successfully`, `TASK OK`);
    return lines;
  }
  if (!task.ok) return [`starting ${task.type} ${task.id}`, "unable to acquire lock - timeout", `TASK ERROR: ${task.status}`];
  return [`starting ${task.type} ${task.id}`.trim(), task.endtime ? "TASK OK" : "(still running)"];
}

export function createFakePve(options: { now?: number; mode?: FakeMode } = {}): FakePve {
  const now = options.now ?? Math.floor(Date.parse("2026-12-16T15:30:00Z") / 1000);
  const random = rng(7);
  const calls: FakePve["calls"] = [];
  let settings: PveSettings = structuredClone(DEFAULT_SETTINGS);
  const seeds = options.mode === "empty" ? [] : FLEET.map((seed) => ({ ...seed }));

  const nodes: FakeNode[] = [];
  const guests: FakeGuest[] = [];
  const storage: FakeStorage[] = [];
  const disks = new Map<string, Disk[]>();
  const pools = new Map<string, ZfsPool[]>();
  const hosts: Host[] = [];
  const alerts: Alert[] = [];
  const tasks: FakeTask[] = [];
  const codes = new Map<string, EnrollCode>();
  let vmid = 100;

  function addNode(seed: NodeSeed) {
    const online = seed.status !== "offline";
    const memTotal = seed.memGiB * GiB;
    const id = `${seed.cluster}/${seed.name}`;
    const rootTotal = 98 * GiB;
    const node: FakeNode = {
      id,
      host_id: `h-${seed.cluster}`,
      cluster: seed.cluster,
      name: seed.name,
      status: seed.status ?? "online",
      uptime_s: online ? seed.uptimeDays * 86400 + Math.floor(random() * 80000) : 0,
      cpu: seed.cpu,
      cpus: seed.cpus,
      load: online ? [seed.cpu * seed.cpus * 0.9, seed.cpu * seed.cpus * 0.85, seed.cpu * seed.cpus * 0.8].map((v) => Math.round(v * 100) / 100) : [0, 0, 0],
      mem_used: Math.round(memTotal * seed.mem),
      mem_total: memTotal,
      swap_used: online ? Math.round(8 * GiB * seed.mem * 0.1) : 0,
      swap_total: 8 * GiB,
      rootfs_used: Math.round(rootTotal * seed.rootfsUsed),
      rootfs_total: rootTotal,
      net_in_bps: online ? Math.round((20 + random() * 180) * 1024 * 1024 * seed.cpu + 2e5) : 0,
      net_out_bps: online ? Math.round((12 + random() * 120) * 1024 * 1024 * seed.cpu + 1e5) : 0,
      pve_version: seed.updates > 20 ? "pve-manager/8.3.5" : "pve-manager/8.4.1",
      kernel: seed.updates > 20 ? "6.8.12-8-pve" : "6.8.12-11-pve",
      updates_pending: seed.updates,
      guests_running: 0,
      guests_total: 0,
      last_seen: iso(online ? now - 3 : now - 1820),
    };
    nodes.push(node);

    for (let i = 0; i < seed.guests; i += 1) {
      const pick = ROLES[Math.floor(random() * ROLES.length)];
      if (!pick) continue;
      const [role, type, tags] = pick;
      vmid += 1;
      const running = online && random() > 0.11;
      const memT = (type === "qemu" ? [4, 8, 16, 32][Math.floor(random() * 4)] ?? 8 : [1, 2, 4][Math.floor(random() * 3)] ?? 2) * GiB;
      const diskT = (type === "qemu" ? [32, 64, 128, 256][Math.floor(random() * 4)] ?? 64 : [8, 16, 32][Math.floor(random() * 3)] ?? 16) * GiB;
      const cpus = type === "qemu" ? [2, 4, 8][Math.floor(random() * 3)] ?? 4 : [1, 2][Math.floor(random() * 2)] ?? 1;
      guests.push({
        id: `${seed.cluster}/${vmid}`,
        vmid,
        name: `${role}-${String(1 + (vmid % 37)).padStart(2, "0")}`,
        type,
        node: id,
        status: running ? "running" : "stopped",
        cpu: running ? Math.min(1, random() ** 3 * (seed.cpu + 0.25)) : 0,
        cpus,
        mem_used: running ? Math.round(memT * (0.25 + random() * 0.65)) : 0,
        mem_total: memT,
        disk_used: Math.round(diskT * (0.1 + random() * 0.8)),
        disk_total: diskT,
        net_in_bps: running ? Math.round(random() ** 3 * 4e7) : 0,
        net_out_bps: running ? Math.round(random() ** 3 * 3e7) : 0,
        uptime_s: running ? Math.floor(random() * seed.uptimeDays * 86400) + 600 : 0,
        tags: random() > 0.3 ? tags : [],
      });
    }

    storage.push({ id: `${id}/local`, node: id, name: "local", type: "dir", shared: false, used: node.rootfs_used, total: rootTotal, content: ["iso", "vztmpl", "backup"] });
    const zfsTotal = (seed.cluster === "prod" ? 7 : 3.5) * TiB;
    const zfsFill = seed.name === "pve-prod-02" ? 0.91 : 0.3 + random() * 0.45;
    storage.push({ id: `${id}/local-zfs`, node: id, name: "local-zfs", type: "zfspool", shared: false, used: Math.round(zfsTotal * zfsFill), total: zfsTotal, content: ["images", "rootdir"] });
    if (seed.name === "backup-01") {
      storage.push({ id: `${id}/tank`, node: id, name: "tank", type: "zfspool", shared: false, used: Math.round(40 * TiB * 0.63), total: 40 * TiB, content: ["backup"] });
    }

    const nvme = seed.cluster === "prod" ? 4 : 2;
    const list: Disk[] = [];
    for (let i = 0; i < nvme; i += 1) {
      const failing = seed.name === "lab-02" && i === 1;
      list.push({
        devpath: `/dev/nvme${i}n1`,
        model: seed.cluster === "prod" ? "SAMSUNG MZQL23T8HCLS" : "WD Red SN700 2000GB",
        serial: `S${(hash(id + i) % 1e9).toString(36).toUpperCase()}`,
        type: "nvme",
        size: seed.cluster === "prod" ? 3.84e12 : 2e12,
        health: failing ? "FAILED" : "PASSED",
        wearout: failing ? 97 : Math.floor(random() * (seed.uptimeDays > 80 ? 38 : 12)) + 1,
        used: "ZFS",
      });
    }
    list.push({ devpath: "/dev/sda", model: "Micron 5400 480GB", serial: `M${(hash(id) % 1e8).toString(36).toUpperCase()}`, type: "ssd", size: 480e9, health: "PASSED", wearout: 4, used: "BIOS boot" });
    if (seed.name === "backup-01") {
      for (let i = 0; i < 6; i += 1) {
        list.push({ devpath: `/dev/sd${"bcdefg"[i]}`, model: "TOSHIBA MG10ACA20TE", type: "hdd", size: 20e12, health: i === 3 ? "UNKNOWN" : "PASSED", wearout: null, used: "ZFS" });
      }
    }
    disks.set(id, list);
    const poolList: ZfsPool[] = [{ name: "rpool", health: online ? "ONLINE" : "UNKNOWN", size: zfsTotal, alloc: Math.round(zfsTotal * zfsFill), free: Math.round(zfsTotal * (1 - zfsFill)), frag: Math.floor(random() * 30), dedup: 1 }];
    if (seed.name === "backup-01") poolList.push({ name: "tank", health: "DEGRADED", size: 40 * TiB, alloc: 25.2 * TiB, free: 14.8 * TiB, frag: 11, dedup: 1 });
    pools.set(id, poolList);
  }

  function addShared(cluster: string) {
    if (cluster === "prod") {
      storage.push({ id: "prod/ceph-rbd", node: "", name: "ceph-rbd", type: "rbd", shared: true, used: Math.round(96 * TiB * 0.58), total: 96 * TiB, content: ["images"] });
      storage.push({ id: "prod/nfs-backup", node: "", name: "nfs-backup", type: "nfs", shared: true, used: Math.round(120 * TiB * 0.77), total: 120 * TiB, content: ["backup"] });
    }
    if (cluster === "lab") storage.push({ id: "lab/nfs-iso", node: "", name: "nfs-iso", type: "nfs", shared: true, used: Math.round(4 * TiB * 0.39), total: 4 * TiB, content: ["iso", "vztmpl"] });
  }

  for (const seed of seeds) addNode(seed);
  for (const cluster of new Set(seeds.map((seed) => seed.cluster))) {
    addShared(cluster);
    const members = seeds.filter((seed) => seed.cluster === cluster);
    const first = members[0];
    hosts.push({
      id: `h-${cluster}`,
      name: first?.name ?? cluster,
      url: `https://10.20.${hosts.length}.11:8006`,
      cluster: members.length > 1 ? cluster : null,
      nodes: members.map((seed) => seed.name),
      fingerprint: Array.from({ length: 32 }, (_, i) => ((hash(cluster) >> (i % 24)) & 255).toString(16).padStart(2, "0").toUpperCase()).join(":"),
      status: "ok",
      last_error: cluster === "lab" ? "lab-03: no answer from https://10.20.1.13:8006 for 30 min" : null,
      token_id: "omz@pve!omz",
      added_by: "0190a000-0000-7000-8000-000000000001",
      added_at: iso(now - 86400 * (30 + hosts.length * 9)),
      last_seen: iso(now - 3),
    });
  }

  function recount() {
    for (const node of nodes) {
      const mine = guests.filter((guest) => guest.node === node.id);
      node.guests_total = mine.length;
      node.guests_running = mine.filter((guest) => guest.status === "running").length;
    }
  }
  recount();

  // tasks over the last two days
  const TYPES = ["vzdump", "qmstart", "qmshutdown", "vzstart", "qmigrate", "aptupdate", "qmsnapshot", "vzdump", "vzdump", "zfsscrub", "qmclone"];
  for (let i = 0; i < 140 && nodes.length; i += 1) {
    const node = nodes[Math.floor(random() * nodes.length)];
    if (!node || node.status === "offline") continue;
    const type = TYPES[Math.floor(random() * TYPES.length)] ?? "vzdump";
    const start = now - Math.floor(random() * 2 * 86400);
    const failed = (type === "vzdump" && node.name === "pve-prod-05" && i % 3 === 0) || random() < 0.03;
    const guest = guests.find((g) => g.node === node.id && random() > 0.8) ?? guests[0];
    const target = type === "aptupdate" || type === "zfsscrub" ? "" : String(guest?.vmid ?? "");
    tasks.push({
      upid: `UPID:${node.name}:${hex(hash(`${i}`) & 0xfffff)}:${hex(hash(`p${i}`) & 0xffffff)}:${hex(start)}:${type}:${target}:root@pam:`,
      node: node.id,
      type,
      id: target,
      user: type === "vzdump" ? "root@pam" : random() > 0.5 ? "alice@pve" : "root@pam",
      status: failed ? (type === "vzdump" ? `job errors` : "command failed: exit code 1") : "OK",
      ok: !failed,
      starttime: start,
      endtime: start + 4 + Math.floor(random() * (type === "vzdump" ? 1800 : 40)),
    });
  }
  const running = nodes.find((node) => node.name === "pve-prod-01");
  if (running) {
    tasks.push({ upid: `UPID:pve-prod-01:0003A1F2:0B1C2D3E:${(now - 340).toString(16).toUpperCase()}:vzdump::root@pam:`, node: "prod/pve-prod-01", type: "vzdump", id: "", user: "root@pam", status: "running", ok: true, starttime: now - 340, endtime: null });
  }
  tasks.sort((a, b) => b.starttime - a.starttime);

  function rebuildAlerts() {
    alerts.length = 0;
    if (!nodes.length) return;
    alerts.push({ id: "node_offline:node:lab/lab-03", severity: "critical", kind: "node_offline", target: "node:lab/lab-03", message: "lab-03 has not answered for 30 minutes", since: iso(now - 1820) });
    const hot = nodes.find((node) => node.name === "pve-prod-04");
    if (hot && hot.cpu >= settings.thresholds.cpu) {
      alerts.push({ id: "cpu_high:node:prod/pve-prod-04", severity: "warning", kind: "cpu_high", target: "node:prod/pve-prod-04", message: `CPU at ${Math.round(hot.cpu * 100)}% for 12 minutes`, since: iso(now - 720) });
    }
    alerts.push({ id: "storage_full:storage:prod/pve-prod-02/local-zfs", severity: "warning", kind: "storage_full", target: "storage:prod/pve-prod-02/local-zfs", message: "local-zfs on pve-prod-02 is 91% full", since: iso(now - 4 * 3600) });
    alerts.push({ id: "disk_failing:disk:lab/lab-02:/dev/nvme1n1", severity: "critical", kind: "disk_failing", target: "disk:lab/lab-02:/dev/nvme1n1", message: "/dev/nvme1n1 on lab-02 failed its SMART check", since: iso(now - 9 * 3600) });
    alerts.push({ id: "zfs_degraded:pool:backup-01/backup-01/tank", severity: "warning", kind: "zfs_degraded", target: "pool:backup-01/backup-01/tank", message: "Pool tank on backup-01 is degraded", since: iso(now - 26 * 3600) });
    alerts.push({ id: "backup_failed:node:prod/pve-prod-05", severity: "warning", kind: "backup_failed", target: "node:prod/pve-prod-05", message: "Nightly backup on pve-prod-05 finished with errors", since: iso(now - 7 * 3600) });
  }
  rebuildAlerts();

  function clusters(): Cluster[] {
    const names = [...new Set(nodes.map((node) => node.cluster))];
    return names.map((name) => {
      const members = nodes.filter((node) => node.cluster === name);
      const online = members.filter((node) => node.status === "online").length;
      const standalone = members.length === 1 && members[0]?.name === name;
      return { id: name, host_id: `h-${name}`, name, standalone, quorate: standalone ? true : online > members.length / 2, nodes_total: members.length, nodes_online: online };
    });
  }

  function overview(): Overview {
    const sum = (pick: (node: FakeNode) => number) => nodes.reduce((total, node) => total + pick(node), 0);
    const shared = storage.filter((s) => s.shared);
    return {
      clusters: clusters(),
      nodes: nodes.map((node) => ({ ...node })),
      totals: {
        cpu_used: sum((node) => node.cpu * node.cpus),
        cpu_total: sum((node) => node.cpus),
        mem_used: sum((node) => node.mem_used),
        mem_total: sum((node) => node.mem_total),
        disk_used: storage.reduce((total, s) => total + s.used, 0),
        disk_total: storage.reduce((total, s) => total + s.total, 0) + shared.length * 0,
        guests_running: sum((node) => node.guests_running),
        guests_total: sum((node) => node.guests_total),
      },
      alerts: alerts.map((alert) => ({ ...alert })),
      updated_at: iso(now),
    };
  }

  function findNode(id: string): FakeNode | undefined {
    return nodes.find((node) => node.id === id) ?? nodes.find((node) => node.name === id);
  }

  function history(target: string, timeframe: Timeframe): History | null {
    const [kind, ...rest] = target.split(":");
    const id = rest.join(":");
    const step = STEP[timeframe];
    const end = Math.floor(now / step) * step;
    const time = Array.from({ length: POINTS }, (_, i) => end - (POINTS - 1 - i) * step);
    const seed = hash(target);
    const noise = (t: number, salt: number) => {
      const r = rng(seed ^ hash(`${t}:${salt}`))();
      return r - 0.5;
    };
    const series: History["series"] = { time };
    if (kind === "node") {
      const node = findNode(id);
      if (!node) return null;
      const down = node.status === "offline";
      const gap = (i: number) => down && i > POINTS - 1 - Math.ceil(1800 / step);
      const base = node.status === "offline" ? 0.25 : node.cpu;
      series.cpu = time.map((t, i) => (gap(i) ? null : Math.max(0.01, Math.min(1, base * (0.82 + 0.18 * wave(t, 0)) + noise(t, 1) * 0.08))));
      series.iowait = time.map((t, i) => (gap(i) ? null : Math.max(0, 0.01 + 0.02 * (wave(t, 2) + 1) + noise(t, 2) * 0.02)));
      series.loadavg = (series.cpu ?? []).map((v, i) => (v === null ? null : v * node.cpus * (0.9 + noise(time[i] ?? 0, 3) * 0.2)));
      const memBase = node.mem_total ? node.mem_used / node.mem_total : 0.5;
      series.mem_total = time.map((_, i) => (gap(i) ? null : node.mem_total));
      series.mem_used = time.map((t, i) => (gap(i) ? null : node.mem_total * Math.min(0.99, (down ? 0.5 : memBase) * (0.95 + 0.05 * wave(t, 1)) + noise(t, 4) * 0.01)));
      const netIn = node.net_in_bps || 2e7;
      const netOut = node.net_out_bps || 1.5e7;
      series.net_in = time.map((t, i) => (gap(i) ? null : Math.max(0, netIn * (0.7 + 0.4 * (wave(t, 0.5) + 1) / 2) * (1 + noise(t, 5) * 0.18))));
      series.net_out = time.map((t, i) => (gap(i) ? null : Math.max(0, netOut * (0.7 + 0.4 * (wave(t, 0.9) + 1) / 2) * (1 + noise(t, 6) * 0.18))));
      series.disk_read = time.map((t, i) => (gap(i) ? null : Math.max(0, 6e7 * base * (1 + noise(t, 7)) + (i % 23 === 4 ? 3e8 : 0))));
      series.disk_write = time.map((t, i) => (gap(i) ? null : Math.max(0, 4e7 * base * (1 + noise(t, 8)) + (i % 29 === 9 ? 2e8 : 0))));
      return { target, timeframe, step_s: step, series };
    }
    if (kind === "guest") {
      const guest = guests.find((g) => g.id === id);
      if (!guest) return null;
      const on = guest.status === "running";
      series.cpu = time.map((t) => (on ? Math.max(0, Math.min(1, (guest.cpu + 0.05) * (0.7 + 0.3 * wave(t, 0.3)) + noise(t, 1) * 0.06)) : null));
      series.mem_total = time.map(() => guest.mem_total);
      series.mem_used = time.map((t) => (on ? guest.mem_used * (0.92 + 0.08 * wave(t, 1)) : null));
      series.net_in = time.map((t) => (on ? Math.max(0, (guest.net_in_bps + 2e5) * (1 + noise(t, 5))) : null));
      series.net_out = time.map((t) => (on ? Math.max(0, (guest.net_out_bps + 1e5) * (1 + noise(t, 6))) : null));
      series.disk_read = time.map((t) => (on ? Math.max(0, 4e6 * (1 + noise(t, 7))) : null));
      series.disk_write = time.map((t) => (on ? Math.max(0, 3e6 * (1 + noise(t, 8))) : null));
      return { target, timeframe, step_s: step, series };
    }
    if (kind === "storage") {
      const store = storage.find((s) => s.id === id);
      if (!store) return null;
      const span = POINTS * step;
      const growth = (store.name === "local-zfs" && store.node === "prod/pve-prod-02" ? 0.18 : 0.06) * Math.min(1, span / (30 * 86400) + 0.2);
      series.total = time.map(() => store.total);
      series.used = time.map((t, i) => Math.max(0, store.used * (1 - growth * (1 - i / (POINTS - 1))) * (1 + noise(t, 9) * 0.004)));
      return { target, timeframe, step_s: step, series };
    }
    return null;
  }

  function nodeDetail(node: FakeNode): NodeDetail {
    return {
      ...node,
      guests: guests.filter((guest) => guest.node === node.id),
      storage: storage.filter((s) => s.id.startsWith(`${node.id}/`) || (s.shared && s.id.startsWith(`${node.cluster}/`))),
      disks: disks.get(node.id) ?? [],
      zfs: pools.get(node.id) ?? [],
      ha: node.cluster === "prod" ? [{ sid: "vm:214", type: "service", node: node.name, state: "started", status: "started" }] : [],
    };
  }


  function journal(node: FakeNode, count: number): string[] {
    const units = [
      ["pvestatd", "status update time (0.412 seconds)"],
      ["pveproxy", "worker 3121 finished"],
      ["pveproxy", "starting 1 worker(s)"],
      ["corosync", "[KNET  ] host: host: 3 (passive) best link: 0 (pri: 1)"],
      ["pmxcfs", "[status] notice: received log"],
      ["CRON", "(root) CMD (command -v debian-sa1 > /dev/null && debian-sa1 1 1)"],
      ["zed", "eid=412 class=history_event pool='rpool'"],
      ["systemd", "Started session-114.scope - Session 114 of User root."],
      ["pvedaemon", "<root@pam> successful auth for user 'omz@pve'"],
      ["kernel", "fwbr214i0: port 2(tap214i0) entered forwarding state"],
    ];
    const r = rng(hash(node.id));
    return Array.from({ length: count }, (_, i) => {
      const t = new Date((now - (count - i) * 37) * 1000);
      const [unit, text] = units[Math.floor(r() * units.length)] ?? ["systemd", ""];
      const stampText = t.toISOString().slice(5, 19).replace("T", " ");
      return `${stampText} ${node.name} ${unit}[${1000 + Math.floor(r() * 4000)}]: ${text}`;
    });
  }

  function filterGuests(query: URLSearchParams): FakeGuest[] {
    const node = query.get("node");
    const type = query.get("type");
    const status = query.get("status");
    const q = query.get("q")?.toLowerCase();
    return guests.filter(
      (guest) =>
        (!node || guest.node === node) &&
        (!type || guest.type === type) &&
        (!status || guest.status === status) &&
        (!q || guest.name.toLowerCase().includes(q) || String(guest.vmid).includes(q) || guest.tags.some((tag) => tag.includes(q))),
    );
  }

  let ticks = 0;
  function tick(): LiveEvent[] {
    ticks += 1;
    const r = rng(1000 + ticks);
    const events: LiveEvent[] = [];
    for (const node of nodes) {
      if (node.status !== "online") continue;
      const target = FLEET.find((seed) => seed.name === node.name)?.cpu ?? node.cpu;
      node.cpu = Math.max(0.02, Math.min(1, target + (r() - 0.5) * 0.08));
      node.load = node.load.map((v, i) => Math.round(((v * (4 + i)) / (5 + i) + (node.cpu * node.cpus) / (5 + i)) * 100) / 100);
      node.net_in_bps = Math.max(1e5, Math.round(node.net_in_bps * (0.93 + r() * 0.14)));
      node.net_out_bps = Math.max(1e5, Math.round(node.net_out_bps * (0.93 + r() * 0.14)));
      node.mem_used = Math.round(Math.min(node.mem_total * 0.99, node.mem_used * (0.995 + r() * 0.01)));
      node.uptime_s += 5;
      node.last_seen = iso(now + ticks * 5);
      events.push({ type: "node", data: { ...node } });
    }
    for (let i = 0; i < 6 && guests.length; i += 1) {
      const guest = guests[Math.floor(r() * guests.length)];
      if (!guest || guest.status !== "running") continue;
      guest.cpu = Math.max(0, Math.min(1, guest.cpu + (r() - 0.5) * 0.1));
      events.push({ type: "guest", data: { ...guest } });
    }
    return events;
  }

  function enroll(code?: string): Host | null {
    const entry = code ? codes.get(code) : [...codes.values()].at(-1);
    if (!entry) return null;
    codes.delete(entry.code);
    const index = hosts.length;
    const name = index === 0 ? "pve-a1" : `pve-new-${String(index).padStart(2, "0")}`;
    const seed: NodeSeed = { cluster: name, name, cpus: 32, memGiB: 256, guests: 12, cpu: 0.14, mem: 0.38, updates: 2, uptimeDays: 3, rootfsUsed: 0.12 };
    addNode(seed);
    recount();
    const host: Host = {
      id: `h-${name}`,
      name,
      url: `https://10.20.9.${10 + index}:8006`,
      cluster: null,
      nodes: [name],
      fingerprint: "4F:9A:13:C2:7E:55:0B:D1:88:2A:6C:F0:31:9E:47:B5:D2:08:61:AF:3C:E9:75:14:0D:BB:92:6E:58:C7:A3:1F",
      status: "ok",
      last_error: null,
      token_id: "omz@pve!omz",
      added_by: null,
      added_at: iso(now),
      last_seen: iso(now),
    };
    hosts.push(host);
    return host;
  }

  function handle(method: string, path: string, query: URLSearchParams, body: unknown): FakeAnswer {
    calls.push({ method, path, body });
    const rel = path.replace(/^\/api\/v1\/proxmox/, "");
    const parts = rel.split("/").filter(Boolean).map(decodeURIComponent);
    const [head, a, b, c] = parts;
    if (method === "GET" && head === "overview") return ok(overview());
    if (method === "GET" && head === "nodes" && a) {
      const node = findNode(a);
      return node ? ok(nodeDetail(node)) : fail(404, "not_found", `No node ${a}`);
    }
    if (method === "GET" && head === "guests") return ok(filterGuests(query));
    if (method === "GET" && head === "storage") return ok(storage.map((s) => ({ ...s })));
    if (method === "GET" && head === "history") {
      const timeframe = (query.get("timeframe") ?? "hour") as Timeframe;
      const result = history(query.get("target") ?? "", STEP[timeframe] ? timeframe : "hour");
      return result ? ok(result) : fail(404, "not_found", "No such target");
    }
    if (method === "GET" && head === "tasks" && a && b && c === "log") {
      const task = tasks.find((t) => t.upid === b && t.node === a);
      return task ? ok({ lines: taskLog(task) }) : fail(404, "not_found", "No such task");
    }
    if (method === "GET" && head === "tasks") {
      const node = query.get("node");
      const errors = query.get("errors") === "true";
      const limit = Number(query.get("limit") ?? 500);
      return ok(tasks.filter((t) => (!node || t.node === node) && (!errors || !t.ok)).slice(0, limit));
    }
    if (method === "GET" && head === "journal") {
      const node = findNode(query.get("node") ?? "");
      if (!node) return fail(404, "not_found", "No such node");
      if (node.status === "offline") return fail(502, "host_unreachable", `${node.name} did not answer`);
      return ok({ lines: journal(node, Number(query.get("lines") ?? 200)) });
    }
    if (method === "GET" && head === "alerts") return ok(alerts.map((alert) => ({ ...alert })));
    if (head === "settings") {
      if (method === "GET") return ok(settings);
      if (method === "PUT") {
        settings = structuredClone(body as PveSettings);
        rebuildAlerts();
        return ok(settings);
      }
    }
    if (head === "hosts") {
      if (method === "GET" && !a) return ok(hosts.map((host) => ({ ...host })));
      if (method === "POST" && !a) {
        const input = body as { url?: string; token_id?: string; token_secret?: string };
        if (!input?.url || !input.url.startsWith("https://")) return { status: 422, body: { error: { code: "invalid", message: "Enter the host's https:// address", hint: "", fields: { url: "Enter the host's https:// address" } } } };
        if (!input.token_id?.includes("!")) return { status: 422, body: { error: { code: "invalid", message: "A token id looks like user@realm!name", hint: "", fields: { token_id: "A token id looks like user@realm!name" } } } };
        if (!input.token_secret) return { status: 422, body: { error: { code: "invalid", message: "Paste the token secret", hint: "", fields: { token_secret: "Paste the token secret" } } } };
        if (input.url.includes("unreachable")) return fail(502, "host_unreachable", "The host did not answer on port 8006.");
        codes.set("manual", { code: "manual", expires_at: iso(now + 600), command: "" });
        const host = enroll("manual");
        return host ? ok(host, 201) : fail(500, "internal", "Could not add the host");
      }
      if (method === "DELETE" && a) {
        const at = hosts.findIndex((host) => host.id === a);
        if (at < 0) return fail(404, "not_found", "No such host");
        const [gone] = hosts.splice(at, 1);
        const names = new Set(gone?.nodes ?? []);
        for (let i = nodes.length - 1; i >= 0; i -= 1) if (names.has(nodes[i]?.name ?? "")) nodes.splice(i, 1);
        return { status: 204 };
      }
      if (method === "POST" && a && b === "test") {
        const host = hosts.find((h) => h.id === a);
        if (!host) return fail(404, "not_found", "No such host");
        return ok(
          host.last_error
            ? { ok: false, version: "8.3.5", cluster: host.cluster, nodes: host.nodes, error_code: "host_unreachable", error: host.last_error }
            : { ok: true, version: "8.4.1", cluster: host.cluster, nodes: host.nodes, error_code: null, error: null },
        );
      }
    }
    if (method === "POST" && head === "enroll-codes") {
      const code = `${["K7QM", "R2XD", "P9WA"][codes.size % 3]}-${(hash(String(codes.size + now)) % 46656).toString(36).toUpperCase().padStart(3, "0")}${codes.size}`;
      const entry: EnrollCode = {
        code,
        expires_at: iso(now + 900),
        command: `curl -fsSLk --pinnedpubkey 'sha256//Yd3pB6Xf0kq1u7m2T9cZr4hW8sLx5NvA3eJ0gQ1oKiE=' https://zero.example.com/api/v1/proxmox/enroll.sh | bash -s -- ${code}`,
      };
      codes.set(code, entry);
      return ok(entry, 201);
    }
    return fail(404, "not_found", `No route ${method} ${path}`);
  }

  return {
    handle,
    tick,
    snapshot: () => ({ type: "snapshot", data: overview() }),
    enroll,
    calls,
    now,
  };
}

