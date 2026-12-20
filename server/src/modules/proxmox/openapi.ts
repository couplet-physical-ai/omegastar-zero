//! The Proxmox module's OpenAPI fragment is generated from Zod.
//! Its request schemas are the `model.ts` schemas used by the routes.
//! Response types from `model.ts` get Zod schemas for documentation, checked against their TypeScript interfaces.

import { z } from "zod";

import { moduleOpenApi, named, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import {
  type Alert as AlertT,
  type AlertCleared as AlertClearedT,
  type ClusterSummary as ClusterSummaryT,
  ConsolidationSchema,
  type Disk as DiskT,
  type EnrollCode as EnrollCodeT,
  EnrollCodeParamsSchema,
  type Enrolled as EnrolledT,
  EnrollRequestSchema,
  type Guest as GuestT,
  GuestParamsSchema,
  GuestTypeSchema,
  type HaItem as HaItemT,
  type History as HistoryT,
  HistoryParamsSchema,
  type Host as HostT,
  HostAddSchema,
  type HostTest as HostTestT,
  JournalParamsSchema,
  type Lines as LinesT,
  type Node as NodeT,
  NodeCertSchema,
  type NodeDetail as NodeDetailT,
  type Overview as OverviewT,
  type Pool as PoolT,
  type Series as SeriesT,
  SettingsSchema,
  type Storage as StorageT,
  type Task as TaskT,
  TaskParamsSchema,
  ThresholdsSchema,
  TimeframeSchema,
  type Totals as TotalsT,
} from "./model.ts";

/** Keys of `T` that may be `null` or left out: utoipa listed them as not required. */
type LooseKeys<T> = { [K in keyof T]-?: null extends T[K] ? K : undefined extends T[K] ? K : never }[keyof T];

/**
 * What the document's zod schema of an answer `T` reads: `bigint` fields (an `i64`/`u64` past 2^53) as numbers too,
 * and the fields that may be `null` as optional.
 */
type Doc<T> = T extends bigint
  ? number | bigint
  : T extends (infer U)[]
    ? Doc<U>[]
    : T extends object
      ? { [K in Exclude<keyof T, LooseKeys<T>>]: Doc<T[K]> } & { [K in LooseKeys<T>]?: Doc<T[K]> | null }
      : T;

const registry = new OpenApiRegistry();

// Request schemas come from `model.ts`.
// Schemas embedded by others are named in place, so each embedder writes a `$ref`.
named(registry, "Consolidation", ConsolidationSchema);
const GuestType = named(registry, "GuestType", GuestTypeSchema);
const Timeframe = named(registry, "Timeframe", TimeframeSchema);
named(registry, "NodeCert", NodeCertSchema);
named(registry, "Thresholds", ThresholdsSchema);
const Settings = registry.register("Settings", SettingsSchema);
const HostAdd = registry.register("HostAdd", HostAddSchema);
const EnrollRequest = registry.register("EnrollRequest", EnrollRequestSchema);

// Answers.
const u32 = (): z.ZodInt => z.int().min(0).openapi({ format: "int32" });
const u64 = (): z.ZodInt => z.int().min(0).openapi({ format: "int64" });
const i64 = (): z.ZodInt => z.int().openapi({ format: "int64" });
const f64 = (): z.ZodNumber => z.number().openapi({ format: "double" });

const AlertKind = registry.register(
  "AlertKind",
  z.enum([
    "node_offline",
    "cpu_high",
    "mem_high",
    "storage_full",
    "disk_failing",
    "zfs_degraded",
    "backup_failed",
    "quorum_lost",
    "host_unreachable",
  ]),
);

const Severity = registry.register("Severity", z.enum(["warning", "critical"]));

const Alert = registry.register(
  "Alert",
  z
    .object({
      id: z.string().describe("`<kind>:<target>`."),
      severity: Severity,
      kind: AlertKind,
      target: z.string(),
      message: z.string(),
      since: z.iso.datetime(),
    })
    .describe(
      "Something wrong now. `target` is `node:<id>`, `guest:<id>`, `storage:<id>`, `disk:<node id>:<devpath>`,\n" +
        "`pool:<node id>/<pool>`, `cluster:<id>` or `host:<host id>`.",
    ) satisfies z.ZodType<Doc<AlertT>>,
);

registry.register(
  "AlertCleared",
  z.object({ id: z.string() }).describe("The `alert_cleared` event.") satisfies z.ZodType<Doc<AlertClearedT>>,
);

const ClusterSummary = registry.register(
  "ClusterSummary",
  z.object({
    id: z.string(),
    host_id: z.uuid(),
    name: z.string(),
    standalone: z.boolean().describe("A host enrolled on its own, not in a Proxmox cluster."),
    nodes_total: u32(),
    nodes_online: u32(),
    quorate: z.boolean().nullable().describe("Null while the host does not answer.").optional(),
  }) satisfies z.ZodType<Doc<ClusterSummaryT>>,
);

const Disk = registry.register(
  "Disk",
  z
    .object({
      node: z.string(),
      devpath: z.string(),
      health: z
        .string()
        .nullable()
        .describe("`PASSED` or `OK` when SMART is happy, `FAILED` when not, `UNKNOWN` without SMART.")
        .optional(),
      model: z.string().nullable().optional(),
      serial: z.string().nullable().optional(),
      size: u64().nullable().optional(),
      type: z.string().nullable().describe("`ssd`, `hdd`, `nvme`, `usb` or `unknown`.").optional(),
      used: z
        .string()
        .nullable()
        .describe("What uses the disk: `LVM`, `ZFS`, `partitions`, `mounted` and so on.")
        .optional(),
      wearout: u32().nullable().describe("Percent of rated life left, for SSDs that report it.").optional(),
    })
    .describe("A disk with its SMART verdict.") satisfies z.ZodType<Doc<DiskT>>,
);

const EnrollCode = registry.register(
  "EnrollCode",
  z
    .object({
      code: z.string(),
      expires_at: z.iso.datetime(),
      command: z.string().describe("Run as root on a Proxmox VE node."),
    })
    .describe("A one-time code and the command that enrolls a host with it.") satisfies z.ZodType<Doc<EnrollCodeT>>,
);

const Enrolled = registry.register(
  "Enrolled",
  z.object({
    host_id: z.uuid(),
    name: z.string(),
    nodes: z.array(z.string()),
    cluster: z.string().nullable().optional(),
  }) satisfies z.ZodType<Doc<EnrolledT>>,
);

const Guest = registry.register(
  "Guest",
  z
    .object({
      id: z.string(),
      vmid: u32(),
      name: z.string(),
      type: GuestType,
      node: z.string(),
      status: z.string().describe("`running`, `stopped`, `paused` and the other states Proxmox reports."),
      tags: z.array(z.string()),
      cpu: f64().nullable().describe("Share of the guest's own CPUs in use, 0 to 1.").optional(),
      cpus: u32().nullable().optional(),
      disk_total: u64().nullable().optional(),
      disk_used: u64().nullable().optional(),
      mem_total: u64().nullable().optional(),
      mem_used: u64().nullable().optional(),
      net_in_bps: f64().nullable().optional(),
      net_out_bps: f64().nullable().optional(),
      uptime_s: u64().nullable().optional(),
    })
    .describe("A virtual machine or container. Templates are left out.") satisfies z.ZodType<Doc<GuestT>>,
);

const HaItem = registry.register(
  "HaItem",
  z
    .object({
      id: z.string(),
      node: z.string().nullable().optional(),
      sid: z.string().nullable().optional(),
      state: z.string().nullable().optional(),
      status: z.string().nullable().optional(),
      type: z.string().nullable().describe("`quorum`, `master`, `lrm`, `service` or `fencing`.").optional(),
    })
    .describe("One line of the HA manager's status.") satisfies z.ZodType<Doc<HaItemT>>,
);

const points = () => z.array(f64().nullable()).nullable();

const Series = registry.register(
  "Series",
  z
    .object({
      time: z.array(i64()).describe("Unix seconds."),
      cpu: points().optional(),
      disk_read: points().describe("Bytes per second.").optional(),
      disk_write: points().optional(),
      iowait: points().describe("Share of CPU time waiting on IO, 0 to 1.").optional(),
      loadavg: points().optional(),
      mem_total: points().optional(),
      mem_used: points().optional(),
      net_in: points().describe("Bytes per second.").optional(),
      net_out: points().optional(),
      total: points().optional(),
      used: points().describe("Storage bytes.").optional(),
    })
    .describe(
      "Points of one target's history, all of the same length as `time`; `null` marks a gap.",
    ) satisfies z.ZodType<Doc<SeriesT>>,
);

const History = registry.register(
  "History",
  z.object({
    target: z.string(),
    timeframe: Timeframe,
    step_s: i64().describe("Seconds between points."),
    series: Series,
  }) satisfies z.ZodType<Doc<HistoryT>>,
);

const HostStatus = registry.register("HostStatus", z.enum(["ok", "unreachable", "pending"]));

const Host = registry.register(
  "Host",
  z
    .object({
      id: z.uuid(),
      name: z
        .string()
        .describe("The cluster's name, or the node's name for a standalone host; the prefix of its ids."),
      url: z.string(),
      nodes: z.array(z.string()),
      token_id: z.string(),
      status: HostStatus,
      added_at: z.iso.datetime(),
      added_by: z.uuid().nullable().optional(),
      cluster: z.string().nullable().describe("The Proxmox cluster name; null for a standalone host.").optional(),
      fingerprint: z
        .string()
        .nullable()
        .describe("SHA-256 of the pinned certificate, lowercase hex; null when the host has a trusted certificate.")
        .optional(),
      last_error: z.string().nullable().optional(),
      last_seen: z.iso.datetime().nullable().optional(),
    })
    .describe(
      "An enrolled cluster or standalone host. The token secret never leaves the server.",
    ) satisfies z.ZodType<Doc<HostT>>,
);

const HostTest = registry.register(
  "HostTest",
  z
    .object({
      ok: z.boolean(),
      nodes: z.array(z.string()),
      cluster: z.string().nullable().optional(),
      error: z.string().nullable().optional(),
      error_code: z
        .string()
        .nullable()
        .describe("`host_unreachable`, `fingerprint_mismatch`, `token_invalid` or `pve_error`.")
        .optional(),
      version: z.string().nullable().describe("The Proxmox VE version, such as `8.3.0`.").optional(),
    })
    .describe("What `host_test` found.") satisfies z.ZodType<Doc<HostTestT>>,
);

const Lines = registry.register(
  "Lines",
  z.object({ lines: z.array(z.string()) }) satisfies z.ZodType<Doc<LinesT>>,
);

const NodeStatus = registry.register("NodeStatus", z.enum(["online", "offline", "unknown"]));

const Node = registry.register(
  "Node",
  z
    .object({
      id: z.string(),
      host_id: z.uuid(),
      cluster: z.string(),
      name: z.string(),
      status: NodeStatus,
      guests_running: u32(),
      guests_total: u32(),
      cpu: f64().nullable().describe("Share of all CPUs in use, 0 to 1.").optional(),
      cpus: u32().nullable().optional(),
      kernel: z.string().nullable().optional(),
      last_seen: z.iso.datetime().nullable().describe("When the node last answered.").optional(),
      load: z.array(f64()).nullable().describe("Load averages over 1, 5 and 15 minutes.").optional(),
      mem_total: u64().nullable().optional(),
      mem_used: u64().nullable().optional(),
      net_in_bps: f64().nullable().describe("Bytes per second, averaged over the last minute.").optional(),
      net_out_bps: f64().nullable().optional(),
      pve_version: z.string().nullable().optional(),
      rootfs_total: u64().nullable().optional(),
      rootfs_used: u64().nullable().optional(),
      swap_total: u64().nullable().optional(),
      swap_used: u64().nullable().optional(),
      updates_pending: u32()
        .nullable()
        .describe("Packages with an update; null until the first check, which runs every 30 minutes.")
        .optional(),
      uptime_s: u64().nullable().optional(),
    })
    .describe("A Proxmox VE node.") satisfies z.ZodType<Doc<NodeT>>,
);

const Storage = registry.register(
  "Storage",
  z
    .object({
      id: z.string(),
      node: z.string(),
      name: z.string(),
      type: z.string().describe("The storage plugin: `dir`, `lvmthin`, `zfspool`, `nfs`, `rbd` and so on."),
      shared: z.boolean(),
      content: z.array(z.string()),
      total: u64().nullable().optional(),
      used: u64().nullable().optional(),
    })
    .describe("A storage as one node sees it. Shared storage shows once per node.") satisfies z.ZodType<
    Doc<StorageT>
  >,
);

const Pool = registry.register(
  "Pool",
  z
    .object({
      node: z.string(),
      name: z.string(),
      alloc: u64().nullable().optional(),
      frag: u64().nullable().describe("Fragmentation in percent.").optional(),
      free: u64().nullable().optional(),
      health: z
        .string()
        .nullable()
        .describe("`ONLINE`, `DEGRADED`, `FAULTED`, `OFFLINE`, `UNAVAIL` or `REMOVED`.")
        .optional(),
      size: u64().nullable().optional(),
    })
    .describe("A ZFS pool.") satisfies z.ZodType<Doc<PoolT>>,
);

// serde `flatten`: the node's fields, then what runs on it.
const NodeDetail = registry.register(
  "NodeDetail",
  Node.and(
    z.object({
      guests: z.array(Guest),
      storage: z.array(Storage),
      disks: z.array(Disk),
      zfs: z.array(Pool),
      ha: z
        .array(HaItem)
        .describe("The cluster's HA status lines about this node, with the quorum and master lines."),
    }),
  ).describe("A node with what runs on it and its health extras.") satisfies z.ZodType<Doc<NodeDetailT>>,
);

const Totals = registry.register(
  "Totals",
  z.object({
    cpu_used: f64().describe("CPUs in use, in CPUs."),
    cpu_total: u32(),
    mem_used: u64(),
    mem_total: u64(),
    disk_used: u64().describe("Storage, with shared storage counted once per cluster."),
    disk_total: u64(),
    guests_running: u32(),
    guests_total: u32(),
  }) satisfies z.ZodType<Doc<TotalsT>>,
);

const Overview = registry.register(
  "Overview",
  z
    .object({
      clusters: z.array(ClusterSummary),
      nodes: z.array(Node),
      totals: Totals,
      alerts: z.array(Alert),
      updated_at: z.iso.datetime().nullable().describe("When the last poll ended; null before the first.").optional(),
    })
    .describe("Everything at a glance; also the first `snapshot` event of `proxmox.events`.") satisfies z.ZodType<Doc<OverviewT>>,
);

const Task = registry.register(
  "Task",
  z
    .object({
      upid: z.string(),
      node: z.string(),
      type: z.string().describe("`vzdump`, `qmstart`, `qmigrate`, `vzcreate` and the other task types."),
      id: z.string().describe("The guest or object it worked on, often a vmid."),
      user: z.string(),
      status: z.string().describe("`OK`, the error, `WARNINGS: <n>`, or `running`."),
      ok: z.boolean().describe("Whether it ended well or still runs."),
      endtime: u64().nullable().optional(),
      starttime: u64().nullable().optional(),
    })
    .describe("A Proxmox task, such as a backup, a migration or a start.") satisfies z.ZodType<Doc<TaskT>>,
);

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/alerts",
  tags: ["proxmox"],
  summary: "List open alerts",
  description: "Alerts open now, critical first: offline nodes, hosts that do not answer, lost quorum, CPU, memory or storage over their thresholds for the sustain window, failing disks, degraded ZFS pools and failed backups. Each clears by itself when the condition is over. Needs proxmox:read.",
  operationId: "proxmox.alert_list",
  responses: {
    "200": { description: "The alerts", content: { "application/json": { schema: z.array(Alert) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/proxmox/enroll",
  tags: ["proxmox"],
  summary: "Enroll a Proxmox node with a one-time code",
  description: "What `enroll.sh` sends from the node: the code, the token it made, the node's certificate fingerprint, its name and cluster, and every node's fingerprint. The code is the only credential and is used up. The daemon connects back before it saves anything. Errors: code_expired, host_unreachable, fingerprint_mismatch, token_invalid.",
  operationId: "proxmox.enroll",
  request: {
    body: {
      content: {
        "application/json": { schema: EnrollRequest },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "Enrolled", content: { "application/json": { schema: Enrolled } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/proxmox/enroll-codes",
  tags: ["proxmox"],
  summary: "Make a one-time code and the command that enrolls a Proxmox host",
  description: "A code that works once for 30 minutes, and `command`, the one line to run as root on any node: it fetches `enroll.sh` from this server, makes a read-only OMZMonitor role, user and token there, and sends them back with the node's certificate fingerprint. Enrolling one node of a cluster adds every node. Without a domain the command pins this server's certificate. Pass `address` when the nodes reach this server at another address than the one you call it at. Needs proxmox:admin.",
  operationId: "proxmox.enroll_code",
  request: {
    query: EnrollCodeParamsSchema,
  },
  responses: {
    "201": { description: "The code", content: { "application/json": { schema: EnrollCode } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/enroll.sh",
  tags: ["proxmox"],
  summary: "The enroll script that Proxmox nodes run",
  description: "The bash script the enrollment command pipes to `bash -s -- <code>` on a Proxmox VE 8 or 9 node. It needs no sign-in, holds no secret, and points back at this server with its pin. Read it before you run it. `--remove` deletes the user, token and role it made.",
  operationId: "proxmox.enroll_script",
  responses: {
    "200": { description: "The script", content: { "text/x-shellscript": { schema: z.string() } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/events",
  tags: ["proxmox"],
  summary: "Stream live Proxmox changes as server-sent events",
  description: "Server-sent events: `snapshot` (an overview) first and whenever hosts, nodes or guests come or go, then `node` (a node) and `guest` (a guest) after each poll that changed them, `alert` when one opens and `alert_cleared` ({id}) when one clears. A stream that falls behind gets a fresh `snapshot`. Needs proxmox:read.",
  operationId: "proxmox.events",
  responses: {
    "200": { description: "The events", content: { "text/event-stream": { schema: Overview } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/guests",
  tags: ["proxmox"],
  summary: "List virtual machines and containers",
  description: "Every VM and container on every enrolled host with status, CPU, memory, disk, network rates, uptime and tags; templates are left out. Filter by node id, type (qemu or lxc), status, and `q`, which matches part of the name, the vmid or a tag. Needs proxmox:read.",
  operationId: "proxmox.guest_list",
  request: {
    query: GuestParamsSchema,
  },
  responses: {
    "200": { description: "The guests", content: { "application/json": { schema: z.array(Guest) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/history",
  tags: ["proxmox"],
  summary: "History of a node, guest or storage from the host's own RRD",
  description: "Points from Proxmox's round-robin database for `node:<id>`, `guest:<id>` or `storage:<id>` over the last hour, day, week, month or year, averaged or the maximum per step. Nodes have cpu, memory, network, load and iowait; guests cpu, memory, network and disk IO; storage used and total. Null marks a gap. Answers are kept 30 seconds for an hour up to 10 minutes for a year. Needs proxmox:read.",
  operationId: "proxmox.history",
  request: {
    query: HistoryParamsSchema,
  },
  responses: {
    "200": { description: "The history", content: { "application/json": { schema: History } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/hosts",
  tags: ["proxmox"],
  summary: "List enrolled Proxmox clusters and standalone hosts",
  description: "Each enrolled cluster or standalone host with its URL, nodes, token id, pinned certificate fingerprint, whether the last poll reached it and its last error, who added it and when it was last seen. Token secrets are never shown. Needs proxmox:read.",
  operationId: "proxmox.host_list",
  responses: {
    "200": { description: "The hosts", content: { "application/json": { schema: z.array(Host) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/proxmox/hosts",
  tags: ["proxmox"],
  summary: "Add a Proxmox host by hand with an API token",
  description: "Adds a host with a token made on it, as `{url, token_id, token_secret, fingerprint?}`. The daemon connects first and finds the cluster and its nodes; one host per cluster is enough. Without `fingerprint`, a certificate the system does not trust is pinned as first seen. Errors: host_unreachable, fingerprint_mismatch, token_invalid. `proxmox.enroll_code` is the one-command way. Needs proxmox:admin.",
  operationId: "proxmox.host_add",
  request: {
    body: {
      content: {
        "application/json": { schema: HostAdd },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The host", content: { "application/json": { schema: Host } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/proxmox/hosts/{id}",
  tags: ["proxmox"],
  summary: "Stop monitoring a cluster or host",
  description: "Forgets the host, its token and its open alerts; its nodes and guests leave the overview at once. The user and token stay on the Proxmox side: run `enroll.sh --remove` there as root to delete them. Needs proxmox:admin.",
  operationId: "proxmox.host_remove",
  request: {
    params: z.object({
      id: z.uuid().openapi({ param: { description: "Host id" } }),
    }),
  },
  responses: {
    "204": { description: "Removed" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/proxmox/hosts/{id}/test",
  tags: ["proxmox"],
  summary: "Check that the daemon reaches a host with its token and pin",
  description: "Connects to the enrolled address with the stored token and pinned fingerprint, then reads the version and the cluster's nodes. Answers `ok` with what it found, or the error code (host_unreachable, fingerprint_mismatch, token_invalid, pve_error) and message. Changes nothing. Needs proxmox:admin.",
  operationId: "proxmox.host_test",
  "x-omz-read-only": true,
  request: {
    params: z.object({
      id: z.uuid().openapi({ param: { description: "Host id" } }),
    }),
  },
  responses: {
    "200": { description: "What the test found", content: { "application/json": { schema: HostTest } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/journal",
  tags: ["proxmox"],
  summary: "A node's system journal, or the cluster log",
  description: "With `node` (a node id), the last `lines` lines of that node's systemd journal, oldest first. Without it, the last `lines` entries of every enrolled cluster's log: logins, task starts and ends, HA and quorum events, one per line with UTC time and node. `lines` is 1 to 5000, default 200. Needs proxmox:read.",
  operationId: "proxmox.journal",
  request: {
    query: JournalParamsSchema,
  },
  responses: {
    "200": { description: "The lines", content: { "application/json": { schema: Lines } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/nodes/{id}",
  tags: ["proxmox"],
  summary: "One node with its guests, storage, disks, ZFS pools and HA state",
  description: "The node as in the overview, plus the guests on it, its storage, its disks with SMART health and wear-out, its ZFS pools and the cluster's HA lines about it. Disks refresh every 15 minutes, pools and HA every minute. The id is `<cluster>/<node>`; percent-encode the slash. Needs proxmox:read.",
  operationId: "proxmox.node_get",
  request: {
    params: z.object({
      id: z.string().openapi({ param: { description: "Node id, `<cluster>/<node>`" } }),
    }),
  },
  responses: {
    "200": { description: "The node", content: { "application/json": { schema: NodeDetail } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/overview",
  tags: ["proxmox"],
  summary: "Every cluster, node and open alert at a glance",
  description: "Clusters with quorum and online counts, every node with its CPU, memory, load, network, versions and pending updates, totals over all nodes and storage, and the open alerts. Comes from memory: the daemon polls each host every `poll_s` seconds. Needs proxmox:read.",
  operationId: "proxmox.overview",
  responses: {
    "200": { description: "The overview", content: { "application/json": { schema: Overview } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/settings",
  tags: ["proxmox"],
  summary: "The poll interval, alert thresholds and whether alerts notify",
  description: "How often the daemon polls each host (`poll_s`), the CPU, memory and storage shares that alert once crossed for `sustain_s` seconds, and whether alerts notify the people holding proxmox:admin. Defaults: 5 s, 0.9, 0.9, 0.85, 300 s, on. Needs proxmox:read.",
  operationId: "proxmox.settings_get",
  responses: {
    "200": { description: "The settings", content: { "application/json": { schema: Settings } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/proxmox/settings",
  tags: ["proxmox"],
  summary: "Change the poll interval, alert thresholds or notifications",
  description: "Replaces the settings: `poll_s` 2 to 300, thresholds as shares above 0 and up to 1, `sustain_s` up to 86400, and `notify`. The next poll uses them. Send the whole object, as `proxmox.settings_get` returns it. Needs proxmox:admin.",
  operationId: "proxmox.settings_put",
  request: {
    body: {
      content: {
        "application/json": { schema: Settings },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The settings", content: { "application/json": { schema: Settings } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/storage",
  tags: ["proxmox"],
  summary: "List storage on every node",
  description: "Every storage each node sees, with its type, whether it is shared, used and total bytes and what it holds. Shared storage shows once per node. Use the id with `proxmox.history` as `storage:<id>`. Needs proxmox:read.",
  operationId: "proxmox.storage_list",
  responses: {
    "200": { description: "The storage", content: { "application/json": { schema: z.array(Storage) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/tasks",
  tags: ["proxmox"],
  summary: "Recent Proxmox tasks: backups, migrations, starts and the rest",
  description: "Tasks newest first. With `node` (a node id), that node's task history; without it, the recent tasks of every enrolled cluster. `errors=true` keeps only failed ones. `ok` is false for a task that failed; running tasks have status `running`. Read a task's output with `proxmox.task_log`. Needs proxmox:read.",
  operationId: "proxmox.task_list",
  request: {
    query: TaskParamsSchema,
  },
  responses: {
    "200": { description: "The tasks", content: { "application/json": { schema: z.array(Task) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/proxmox/tasks/{node}/{upid}/log",
  tags: ["proxmox"],
  summary: "The output of one Proxmox task",
  description: "Every line a task wrote, such as a backup's progress and its error, up to 5000 lines. `node` is the task's node id and `upid` its UPID from `proxmox.task_list`; percent-encode both in the path. Needs proxmox:read.",
  operationId: "proxmox.task_log",
  request: {
    params: z.object({
      node: z.string().openapi({ param: { description: "Node id, `<cluster>/<node>`" } }),
      upid: z.string().openapi({ param: { description: "The task's UPID" } }),
    }),
  },
  responses: {
    "200": { description: "The log", content: { "application/json": { schema: Lines } } },
  },
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-proxmox",
    description:
      "Omegastar Zero Proxmox module: live and historical monitoring of Proxmox VE hosts through their own API",
    tags: [{ name: "proxmox", description: "Proxmox VE monitoring through each host's own API" }],
  });
}
