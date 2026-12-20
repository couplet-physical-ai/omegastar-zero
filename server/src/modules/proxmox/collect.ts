// Each host poll reads resources, cluster status, and each online node's status every 5 seconds.
// HA, ZFS, network rates, and backups are read every minute.
// SMART and updates are read every 15 minutes.

import { z } from "zod";

import { compareUtf8, logger, value } from "../../core/index.ts";
import { ProxmoxError } from "./error.ts";
import {
  type Conn,
  type DiskEntry,
  type HaEntry,
  type Member,
  type NodeStatus,
  PATIENT,
  type PoolEntry,
  QUICK,
  type Resource,
  SLOW,
  type TaskEntry,
  DiskEntrySchema,
  HaEntrySchema,
  lenient,
  MemberSchema,
  NodeStatusSchema,
  PointsSchema,
  PoolEntrySchema,
  ResourceSchema,
  TaskEntrySchema,
} from "./pve.ts";

/** `Option<Vec<Value>>`: the packages with an update. */
const APT = z.array(value()).nullish();

/** A node's network rates in bytes per second: `[in, out]`. */
export type Rates = [number | null, number | null];

export interface Fast {
  resources: Resource[];
  members: Member[];
  /** By node name, in name order (a `BTreeMap`). */
  statuses: Map<string, NodeStatus>;
}

/** Each part is left out when its read failed, so what was known stays. */
export interface Slow {
  ha: HaEntry[] | null;
  pools: Map<string, PoolEntry[]>;
  net: Map<string, Rates>;
  backups: TaskEntry[] | null;
}

export interface Slower {
  disks: Map<string, DiskEntry[]>;
  updates: Map<string, number>;
}

/** An empty `Slow`, as `Slow::default()`. */
export function slowDefault(): Slow {
  return { ha: null, pools: new Map(), net: new Map(), backups: null };
}

/** An empty `Slower`, as `Slower::default()`. */
export function slowerDefault(): Slower {
  return { disks: new Map(), updates: new Map() };
}

const log = logger("omz_proxmox::collect");

/** `Ord` of `String`: UTF-8 byte order, as a `BTreeMap` keeps its keys. */
function byKey(a: string, b: string): number {
  return compareUtf8(a, b);
}

/** `entries` as a `BTreeMap` would hold them: one per key, the last one wins, in key order. */
function sorted<V>(entries: Iterable<[string, V]>): Map<string, V> {
  const held = new Map<string, V>(entries);
  return new Map([...held.entries()].toSorted(([a], [b]) => byKey(a, b)));
}

function online(resources: Resource[]): string[] {
  return resources
    .filter((res) => res.type === "node" && res.status === "online")
    .flatMap((res) => (res.node == null ? [] : [res.node]));
}

function chainOf(error: unknown): string {
  if (error instanceof ProxmoxError) return error.chain();
  return error instanceof Error ? error.message : String(error);
}

/** The value of a read that worked; a failed read is logged and left out. */
async function kept<T>(what: string, node: string, read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    log.debug("Proxmox read skipped", { error: chainOf(error), what, node });
    return null;
  }
}

/** The 5-second read; `signal` cancels every request of it, as dropping the Rust future did. */
export async function fast(conn: Conn, signal?: AbortSignal): Promise<Fast> {
  // `try_join!`: the first failure drops the other read.
  const first = new AbortController();
  const both = signal === undefined ? first.signal : AbortSignal.any([signal, first.signal]);
  let resources: Resource[];
  let members: Member[];
  try {
    [resources, members] = await Promise.all([
      conn.get(["cluster", "resources"], [], QUICK, z.array(ResourceSchema), both),
      conn.get(["cluster", "status"], [], QUICK, z.array(MemberSchema), both),
    ]);
  } catch (error) {
    first.abort();
    throw error;
  }
  const names = online(resources);
  const reads = names.map(async (name) => {
    const status = await kept(
      "status",
      name,
      conn.get(["nodes", name, "status"], [], QUICK, NodeStatusSchema, signal),
    );
    return status === null ? null : ([name, status] as [string, NodeStatus]);
  });
  const found = (await Promise.all(reads)).filter((entry) => entry !== null);
  return { resources, members, statuses: sorted(found) };
}

/** The newest complete minute of a node's network rates in its hour RRD. */
export function lastRates(points: ReadonlyArray<Record<string, unknown>>): Rates {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point !== undefined && Object.hasOwn(point, "netin")) {
      return [
        point.netin === undefined ? null : lenient.float(point.netin),
        point.netout === undefined ? null : lenient.float(point.netout),
      ];
    }
  }
  return [null, null];
}

export async function slow(conn: Conn, nodes: readonly string[]): Promise<Slow> {
  const ha = await kept(
    "ha",
    "",
    conn.get(["cluster", "ha", "status", "current"], [], PATIENT, z.array(HaEntrySchema)),
  );
  const perNode = nodes.map(async (name) => {
    const rrd: [string, string][] = [
      ["timeframe", "hour"],
      ["cf", "AVERAGE"],
    ];
    const backups: [string, string][] = [
      ["typefilter", "vzdump"],
      ["limit", "50"],
    ];
    const [pools, points, tasks] = await Promise.all([
      kept("zfs", name, conn.get(["nodes", name, "disks", "zfs"], [], PATIENT, z.array(PoolEntrySchema))),
      kept("rrddata", name, conn.get(["nodes", name, "rrddata"], rrd, PATIENT, PointsSchema)),
      kept("tasks", name, conn.get(["nodes", name, "tasks"], backups, PATIENT, z.array(TaskEntrySchema))),
    ]);
    return { name, pools, rates: points === null ? null : lastRates(points), tasks };
  });
  const net: [string, Rates][] = [];
  const pools: [string, PoolEntry[]][] = [];
  const backups: TaskEntry[] = [];
  let everyNode = true;
  for (const read of await Promise.all(perNode)) {
    if (read.rates !== null) net.push([read.name, read.rates]);
    if (read.pools !== null) pools.push([read.name, read.pools]);
    if (read.tasks !== null) {
      backups.push(...read.tasks);
    } else {
      everyNode = false;
    }
  }
  return { ha, pools: sorted(pools), net: sorted(net), backups: everyNode ? backups : null };
}

export async function slower(conn: Conn, nodes: readonly string[]): Promise<Slower> {
  const perNode = nodes.map(async (name) => {
    const [disks, updates] = await Promise.all([
      kept("disks", name, conn.get(["nodes", name, "disks", "list"], [], SLOW, z.array(DiskEntrySchema))),
      kept(
        "apt",
        name,
        conn
          .get(["nodes", name, "apt", "update"], [], PATIENT, APT)
          .then((list) => Math.min((list ?? []).length, 0xffff_ffff)),
      ),
    ]);
    return { name, disks, updates };
  });
  const disks: [string, DiskEntry[]][] = [];
  const updates: [string, number][] = [];
  for (const read of await Promise.all(perNode)) {
    if (read.disks !== null) disks.push([read.name, read.disks]);
    if (read.updates !== null) updates.push([read.name, read.updates]);
  }
  return { disks: sorted(disks), updates: sorted(updates) };
}
