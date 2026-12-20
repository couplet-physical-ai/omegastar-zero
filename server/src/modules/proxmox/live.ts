// What the daemon knows about every enrolled host now, held in memory and rebuilt by each poll,
// and the stream of changes `proxmox.events` sends.

import { type AppState, compareUtf8, logger, timestampMicros } from "../../core/index.ts";
import { Alerts, sustain } from "./alerts.ts";
import type { Change, Found, Look } from "./alerts.ts";
import type { Fast, Slow, Slower } from "./collect.ts";
import type {
  Alert,
  AlertKind,
  ClusterSummary,
  Disk,
  Guest,
  GuestType,
  HaItem,
  Node,
  NodeDetail,
  NodeStatus,
  Overview,
  Pool,
  Severity,
  Storage,
  Thresholds,
  Totals,
} from "./model.ts";
import { lenient } from "./pve.ts";
import type { Conn, NodeStatus as RawStatus, Resource, TaskEntry } from "./pve.ts";
import type { HostRow } from "./store.ts";

/// Proxmox refreshes guest counters about every 10 seconds, so rates are taken over at least that long.
const RATE_WINDOW_S = 10.0;
/// Disks with this much rated life left, or less, alert.
const WEAROUT_LEFT = 10;
const U32_MAX = 4_294_967_295;

/// One change for the open streams.
export type Event =
  /// Hosts, nodes or guests came or went: read everything again.
  | { kind: "Snapshot" }
  | { kind: "Node"; node: Node }
  | { kind: "Guest"; guest: Guest }
  | { kind: "Alert"; alert: Alert }
  | { kind: "Cleared"; id: string };

export type Reach =
  | { kind: "Pending" }
  | { kind: "Ok" }
  | { kind: "Unreachable"; code: string; error: string };

/// One 5-second poll of a host: what it read, or why it could not.
export type Polled =
  | { kind: "Ok"; fast: Fast }
  | { kind: "Err"; code: string; error: string };

/// Rust's `PartialEq` on `Reach`.
export function reachEq(a: Reach, b: Reach): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "Unreachable" && b.kind === "Unreachable") {
    return a.code === b.code && a.error === b.error;
  }
  return true;
}

type Rate = [number | null, number | null];

interface Counter {
  netin: bigint;
  netout: bigint;
  at: string;
  rate: Rate;
}

/// Health extras read less often than the 5-second poll; `null` until first read.
export interface Extras {
  disks: Map<string, Disk[]> | null;
  pools: Map<string, Pool[]> | null;
  ha: HaItem[];
  net: Map<string, Rate>;
  updates: Map<string, number>;
  /// The latest backup task per node and guest, when it failed.
  failed_backups: Found[] | null;
}

function extrasDefault(): Extras {
  return {
    disks: null,
    pools: null,
    ha: [],
    net: new Map(),
    updates: new Map(),
    failed_backups: null,
  };
}

// ---- small helpers: chrono times, ordered maps, deep equality ----

const log = logger("omz_proxmox::live");

/// Microseconds since the epoch of a chrono time, for durations (`DateTime - DateTime` in Rust).
function micros(ts: string): number {
  return Number(timestampMicros(ts));
}

/// `Ord` of `String`, as a `BTreeMap<String, _>` iterates: UTF-8 byte order.
function byKey(a: string, b: string): number {
  return compareUtf8(a, b);
}

/// Values of a string-keyed map in key order, as a `BTreeMap` iterates.
function sortedEntries<V>(map: Map<string, V>): [string, V][] {
  return [...map.entries()].toSorted((x, y) => byKey(x[0], y[0]));
}

function sortedValues<V>(map: Map<string, V>): V[] {
  return sortedEntries(map).map(([, v]) => v);
}

function sortedNumeric<V>(map: Map<number, V>): [number, V][] {
  return [...map.entries()].toSorted((x, y) => x[0] - y[0]);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    if (Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(
      (k) =>
        Object.hasOwn(b, k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sat(n: number): number {
  return Math.min(n, U32_MAX);
}

/// The part after the last `/`, or all of `text`.
function afterSlash(text: string): string {
  const at = text.lastIndexOf("/");
  return at < 0 ? text : text.slice(at + 1);
}

/// One enrolled host as the last polls saw it.
export class HostLive {
  id: string;
  name: string;
  cluster: string | null;
  reach: Reach = { kind: "Pending" };
  quorate: boolean | null = null;
  nodes: Map<string, Node> = new Map();
  guests: Map<number, Guest> = new Map();
  storage: Storage[] = [];
  extras: Extras = extrasDefault();
  counters: Map<number, Counter> = new Map();
  slow_at: string | null = null;
  slower_at: string | null = null;

  constructor(row: Pick<HostRow, "id" | "name" | "cluster">) {
    this.id = row.id;
    this.name = row.name;
    this.cluster = row.cluster ?? null;
  }

  nodeId(node: string): string {
    return `${this.name}/${node}`;
  }

  /// Names of the nodes that answer.
  online(): string[] {
    return sortedValues(this.nodes)
      .filter((node) => node.status === "online")
      .map((node) => node.name);
  }

  /// A deep copy, as Rust's `Clone`.
  clone(): HostLive {
    const copy = new HostLive({ id: this.id, name: this.name, cluster: this.cluster });
    copy.reach = clone(this.reach);
    copy.quorate = this.quorate;
    copy.nodes = clone(this.nodes);
    copy.guests = clone(this.guests);
    copy.storage = clone(this.storage);
    copy.extras = clone(this.extras);
    copy.counters = clone(this.counters);
    copy.slow_at = this.slow_at;
    copy.slower_at = this.slower_at;
    return copy;
  }
}

interface State {
  hosts: Map<string, HostLive>;
  alerts: Alerts;
  restored: boolean;
  updated_at: string | null;
}

function stateDefault(): State {
  return { hosts: new Map(), alerts: new Alerts(), restored: false, updated_at: null };
}

function noop(): void {}

/// `tokio::sync::Notify`: `notifyOne` wakes one waiter, or leaves one permit for the next.
export class Notify {
  private waiters: (() => void)[] = [];
  private permit = false;

  notifyOne(): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter();
    } else {
      this.permit = true;
    }
  }

  /// Waits for a notification; `cancel` stops waiting without using up a later one.
  wait(): { promise: Promise<void>; cancel: () => void } {
    if (this.permit) {
      this.permit = false;
      return { promise: Promise.resolve(), cancel: noop };
    }
    let wake: () => void = noop;
    const promise = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.waiters.push(wake);
    return {
      promise,
      cancel: () => {
        this.waiters = this.waiters.filter((w) => w !== wake);
      },
    };
  }

  notified(): Promise<void> {
    return this.wait().promise;
  }
}

type Cached = [string, Conn];

/// The module's shared state, one per server ([`live`]).
export class Live {
  private state: State = stateDefault();
  private listeners = new Set<(event: Event) => void>();
  /// Polls at once, as after a host was added.
  readonly wake = new Notify();
  private conns = new Map<string, Cached>();

  /// Hears every event from now on; returns the function that stops it.
  subscribe(listener: (event: Event) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(events: Event[]): void {
    for (const event of events) {
      if (this.listeners.size === 0) {
        log.debug("no Proxmox stream is open");
        return;
      }
      // A snapshot: a listener added or removed during this pass is not called in it (Rust iterated a copy).
      for (const listener of Array.from(this.listeners)) {
        listener(event);
      }
    }
  }

  /// Drops everything, as when the module is turned off.
  reset(): void {
    this.state = stateDefault();
    this.conns.clear();
  }

  /// Whether the open alerts were read back from the database.
  restored(): boolean {
    return this.state.restored;
  }

  restore(open: [string, Alert][]): void {
    this.state.alerts.restore(open);
    this.state.restored = true;
  }

  conn(id: string, updatedAt: string): Conn | null {
    const cached = this.conns.get(id);
    if (cached === undefined || cached[0] !== updatedAt) return null;
    return cached[1];
  }

  keepConn(id: string, updatedAt: string, conn: Conn): void {
    this.conns.set(id, [updatedAt, conn]);
  }

  /// Keeps the hosts in `rows` and forgets the others; their alerts clear.
  retain(rows: readonly Pick<HostRow, "id" | "name" | "cluster">[]): Change[] {
    const keep = new Set(rows.map((row) => row.id));
    for (const id of this.conns.keys()) {
      if (!keep.has(id)) this.conns.delete(id);
    }
    const state = this.state;
    const gone = [...state.hosts.keys()].filter((id) => !keep.has(id)).toSorted(byKey);
    const changes: Change[] = [];
    for (const id of gone) {
      state.hosts.delete(id);
      changes.push(...state.alerts.forget(id));
    }
    for (const row of rows) {
      let host = state.hosts.get(row.id);
      if (host === undefined) {
        host = new HostLive(row);
        state.hosts.set(row.id, host);
      }
      if (host.name !== row.name || host.cluster !== (row.cluster ?? null)) {
        state.hosts.set(row.id, new HostLive(row));
      }
    }
    if (gone.length > 0) {
      this.publish([{ kind: "Snapshot" }]);
    }
    return changes;
  }

  /// Takes in one 5-second poll of `host`.
  applyFast(host: string, polled: Polled, now: string): void {
    this.state.updated_at = now;
    const hostLive = this.state.hosts.get(host);
    if (hostLive === undefined) return;
    const events =
      polled.kind === "Ok"
        ? mergeFast(hostLive, polled.fast, now)
        : unreachableNow(hostLive, polled.code, polled.error);
    this.publish(events);
  }

  applySlow(host: string, slow: Slow): void {
    const hostLive = this.state.hosts.get(host);
    if (hostLive !== undefined) mergeSlow(hostLive, slow);
  }

  applySlower(host: string, slower: Slower): void {
    const hostLive = this.state.hosts.get(host);
    if (hostLive !== undefined) mergeSlower(hostLive, slower);
  }

  /// Marks the slow reads of `host` as started; false when they are not due.
  /// `slow` and `slower` are in milliseconds.
  due(host: string, now: string, slow: number, slower: number): [boolean, boolean] {
    const hostLive = this.state.hosts.get(host);
    if (hostLive === undefined) return [false, false];
    if (hostLive.reach.kind !== "Ok") return [false, false];
    const at = micros(now);
    const slowDue = hostLive.slow_at === null || at - micros(hostLive.slow_at) >= slow * 1000;
    const slowerDue = hostLive.slower_at === null || at - micros(hostLive.slower_at) >= slower * 1000;
    if (slowDue) hostLive.slow_at = now;
    if (slowerDue) hostLive.slower_at = now;
    return [slowDue, slowerDue];
  }

  /// Runs the alert rules over every host and announces what opened and cleared.
  evaluate(thresholds: Thresholds, now: string): Change[] {
    const state = this.state;
    const looks: [string, Look][] = sortedValues(state.hosts).map((host) => [
      host.id,
      look(host, thresholds),
    ]);
    const changes: Change[] = [];
    for (const [host, seen] of looks) {
      changes.push(...state.alerts.observe(host, seen, now, (kind: AlertKind) => sustain(kind, thresholds)));
    }
    this.announce(changes);
    return changes;
  }

  announce(changes: readonly Change[]): void {
    this.publish(
      changes.map(
        (change): Event =>
          change.kind === "Opened"
            ? { kind: "Alert", alert: clone(change.alert) }
            : { kind: "Cleared", id: change.alert.id },
      ),
    );
  }

  /// How each host's last poll went: when it answered, its error and its nodes.
  reach(): Map<string, [Reach, string[]]> {
    const out = new Map<string, [Reach, string[]]>();
    for (const host of sortedValues(this.state.hosts)) {
      out.set(host.id, [clone(host.reach), [...host.nodes.keys()].toSorted(byKey)]);
    }
    return out;
  }

  host(id: string): HostLive | null {
    return this.state.hosts.get(id)?.clone() ?? null;
  }

  alerts(): Alert[] {
    return this.state.alerts.list();
  }

  overview(): Overview {
    return overviewOf(
      sortedValues(this.state.hosts),
      this.state.alerts.list(),
      this.state.updated_at,
    );
  }

  /// The host and node name of node id `id`.
  findNode(id: string): [string, string] | null {
    for (const host of sortedValues(this.state.hosts)) {
      const node = sortedValues(host.nodes).find((n) => n.id === id);
      if (node) return [host.id, node.name];
    }
    return null;
  }

  /// The host of guest id `id`, the guest's node name, type and vmid.
  findGuest(id: string): [string, string, GuestType, number] | null {
    for (const host of sortedValues(this.state.hosts)) {
      const guest = sortedNumeric(host.guests)
        .map(([, g]) => g)
        .find((g) => g.id === id);
      if (guest) return [host.id, afterSlash(guest.node), guest.type, guest.vmid];
    }
    return null;
  }

  /// The host of storage id `id`, its node name and storage name.
  findStorage(id: string): [string, string, string] | null {
    for (const host of sortedValues(this.state.hosts)) {
      const s = host.storage.find((item) => item.id === id);
      if (s) return [host.id, afterSlash(s.node), s.name];
    }
    return null;
  }

  nodeDetail(id: string): NodeDetail | null {
    for (const host of sortedValues(this.state.hosts)) {
      const node = sortedValues(host.nodes).find((n) => n.id === id);
      if (node === undefined) continue;
      return clone({
        ...node,
        guests: sortedNumeric(host.guests)
          .map(([, g]) => g)
          .filter((g) => g.node === node.id),
        storage: host.storage.filter((s) => s.node === node.id),
        disks: host.extras.disks?.get(node.name) ?? [],
        zfs: host.extras.pools?.get(node.name) ?? [],
        ha: host.extras.ha.filter(
          (item) =>
            item.node === null ||
            item.node === node.name ||
            item.type === "quorum" ||
            item.type === "master",
        ),
      });
    }
    return null;
  }

  guests(): Guest[] {
    return clone(
      sortedValues(this.state.hosts).flatMap((host) =>
        sortedNumeric(host.guests).map(([, g]) => g),
      ),
    );
  }

  storage(): Storage[] {
    return clone(sortedValues(this.state.hosts).flatMap((host) => host.storage));
  }
}

/// The key of the module's `Live` among the state's extensions.
const LIVE = Symbol("omz_proxmox::live::Live");

/// The one `Live` of a server, made on first use (`state.extension(Live::default)`).
export function live(state: AppState): Live {
  return state.extension(LIVE, () => new Live());
}

/// A byte counter as a float (`n as f64`: the nearest double past 2^53).
export function float(n: bigint): number {
  return Number(n);
}

/// `u64` addition: the counters are exact `bigint`s, and a sum wraps at 2^64 as Rust's release build does.
function addU64(a: bigint, b: bigint): bigint {
  return BigInt.asUintN(64, a + b);
}

function unreachableNow(hostLive: HostLive, code: string, error: string): Event[] {
  hostLive.reach = { kind: "Unreachable", code, error };
  hostLive.quorate = null;
  const events: Event[] = [];
  for (const node of sortedValues(hostLive.nodes)) {
    if (node.status !== "unknown") {
      node.status = "unknown";
      events.push({ kind: "Node", node: clone(node) });
    }
  }
  return events;
}

function versionOf(pveversion: string): string | null {
  return pveversion.split("/")[1] ?? null;
}

function kernelOf(status: RawStatus): string | null {
  const release = status["current-kernel"]?.release ?? null;
  if (release !== null) return release;
  const kversion = status.kversion ?? null;
  if (kversion === null) return null;
  return kversion.split(/\s+/).filter((w) => w !== "")[1] ?? null;
}

function loadOf(status: RawStatus): number[] | null {
  const load = (status.loadavg ?? [])
    .map((value) => lenient.float(value))
    .filter((n): n is number => n !== null);
  return load.length === 3 ? load : null;
}

export function tagsOf(text: string | null): string[] {
  return (text ?? "").split(/[;, ]/).filter((tag) => tag !== "");
}

/// Rates from the guest's byte counters, taken over at least [`RATE_WINDOW_S`].
function advance(previous: Counter | undefined, netin: bigint, netout: bigint, now: string): Counter {
  if (previous === undefined) {
    return { netin, netout, at: now, rate: [null, null] };
  }
  const seconds = (micros(now) - micros(previous.at)) / 1_000_000;
  if (netin < previous.netin || netout < previous.netout) {
    return { netin, netout, at: now, rate: [0.0, 0.0] };
  }
  if (seconds < RATE_WINDOW_S) {
    return previous;
  }
  return {
    netin,
    netout,
    at: now,
    rate: [float(netin - previous.netin) / seconds, float(netout - previous.netout) / seconds],
  };
}

function guestFrom(hostLive: HostLive, res: Resource, kind: GuestType, now: string): Guest | null {
  const vmid = res.vmid ?? null;
  if (vmid === null) return null;
  const node = res.node ?? null;
  if (node === null) return null;
  const running = res.status === "running";
  const netin = res.netin ?? null;
  const netout = res.netout ?? null;
  let rate: Rate;
  if (running && netin !== null && netout !== null) {
    const counter = advance(hostLive.counters.get(vmid), netin, netout, now);
    hostLive.counters.set(vmid, counter);
    rate = counter.rate;
  } else {
    hostLive.counters.delete(vmid);
    rate = [null, null];
  }
  const disk = res.disk ?? null;
  return {
    id: `${hostLive.name}/${vmid}`,
    vmid,
    name: res.name ?? String(vmid),
    type: kind,
    node: hostLive.nodeId(node),
    status: res.status ?? "unknown",
    cpu: running ? (res.cpu ?? null) : null,
    cpus: res.maxcpu ?? null,
    mem_used: running ? (res.mem ?? null) : null,
    mem_total: res.maxmem ?? null,
    disk_used: disk !== null && disk > 0n ? disk : null,
    disk_total: res.maxdisk ?? null,
    net_in_bps: rate[0],
    net_out_bps: rate[1],
    uptime_s: running ? (res.uptime ?? null) : null,
    tags: tagsOf(res.tags ?? null),
  };
}

function storageFrom(hostLive: HostLive, res: Resource): Storage | null {
  const node = res.node ?? null;
  if (node === null) return null;
  const name = res.storage ?? null;
  if (name === null) return null;
  const total = res.maxdisk ?? null;
  return {
    id: `${hostLive.name}/${node}/${name}`,
    node: hostLive.nodeId(node),
    name,
    type: res.plugintype ?? "",
    shared: res.shared ?? false,
    used: res.disk ?? null,
    total: total !== null && total > 0n ? total : null,
    content: (res.content ?? "").split(",").filter((c) => c !== ""),
  };
}

function nodeFrom(
  hostLive: HostLive,
  res: Resource,
  raw: RawStatus | null,
  now: string,
): Node | null {
  const name = res.node ?? null;
  if (name === null) return null;
  const previous = hostLive.nodes.get(name);
  const online = res.status === "online";
  const state: NodeStatus =
    res.status === "online" ? "online" : res.status === "offline" ? "offline" : "unknown";
  const status = online ? raw : null;
  const metric = (fromStatus: bigint | null, fromRes: bigint | null): bigint | null =>
    online ? (fromStatus ?? fromRes) : null;
  const [netIn, netOut] = hostLive.extras.net.get(name) ?? [null, null];
  const id = hostLive.nodeId(name);
  const onNode = [...hostLive.guests.values()].filter((guest) => guest.node === id);
  const guestsTotal = sat(onNode.length);
  const guestsRunning = sat(onNode.filter((guest) => guest.status === "running").length);
  const pveversion = status?.pveversion ?? null;
  const kernel = status !== null ? kernelOf(status) : null;
  return {
    id,
    host_id: hostLive.id,
    cluster: hostLive.name,
    name,
    status: state,
    uptime_s: metric(status?.uptime ?? null, res.uptime ?? null),
    cpu: online ? (res.cpu ?? status?.cpu ?? null) : null,
    cpus: status?.cpuinfo?.cpus ?? res.maxcpu ?? null,
    load: status !== null ? loadOf(status) : null,
    mem_used: metric(status?.memory?.used ?? null, res.mem ?? null),
    mem_total: status?.memory?.total ?? res.maxmem ?? null,
    swap_used: metric(status?.swap?.used ?? null, null),
    swap_total: status?.swap?.total ?? null,
    rootfs_used: metric(status?.rootfs?.used ?? null, res.disk ?? null),
    rootfs_total: status?.rootfs?.total ?? res.maxdisk ?? null,
    net_in_bps: online ? netIn : null,
    net_out_bps: online ? netOut : null,
    pve_version:
      (pveversion !== null ? versionOf(pveversion) : null) ?? previous?.pve_version ?? null,
    kernel: kernel ?? previous?.kernel ?? null,
    updates_pending: hostLive.extras.updates.get(name) ?? null,
    guests_running: guestsRunning,
    guests_total: guestsTotal,
    last_seen: status !== null ? now : (previous?.last_seen ?? null),
  };
}

/// Replaces the host's nodes, guests and storage with one poll's, and returns what changed.
export function mergeFast(hostLive: HostLive, fast: Fast, now: string): Event[] {
  hostLive.reach = { kind: "Ok" };
  hostLive.quorate =
    hostLive.cluster !== null
      ? (fast.members.find((member) => member.type === "cluster")?.quorate ?? null)
      : true;
  const guests = new Map<number, Guest>();
  const storage: Storage[] = [];
  for (const res of fast.resources) {
    let kind: GuestType;
    if (res.type === "qemu") {
      kind = "qemu";
    } else if (res.type === "lxc") {
      kind = "lxc";
    } else if (res.type === "storage") {
      const s = storageFrom(hostLive, res);
      if (s !== null) storage.push(s);
      continue;
    } else {
      continue;
    }
    if (res.template) continue;
    const guest = guestFrom(hostLive, res, kind, now);
    if (guest !== null) guests.set(guest.vmid, guest);
  }
  for (const vmid of hostLive.counters.keys()) {
    if (!guests.has(vmid)) hostLive.counters.delete(vmid);
  }
  const oldGuests = hostLive.guests;
  hostLive.guests = guests;
  hostLive.storage = storage;
  const nodes = new Map<string, Node>();
  for (const res of fast.resources) {
    if (res.type !== "node") continue;
    const name = res.node ?? null;
    const status = name !== null ? (fast.statuses.get(name) ?? null) : null;
    const node = nodeFrom(hostLive, res, status, now);
    if (node !== null) nodes.set(node.name, node);
  }
  const oldNodes = hostLive.nodes;
  hostLive.nodes = nodes;
  const known = new Set(hostLive.nodes.keys());
  for (const map of [hostLive.extras.disks, hostLive.extras.pools]) {
    if (map === null) continue;
    for (const name of map.keys()) {
      if (!known.has(name)) map.delete(name);
    }
  }
  return diffChanges(oldNodes, hostLive.nodes, oldGuests, hostLive.guests);
}

function sameKeys<K>(a: K[], b: K[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

function diffChanges(
  oldNodes: Map<string, Node>,
  nodes: Map<string, Node>,
  oldGuests: Map<number, Guest>,
  guests: Map<number, Guest>,
): Event[] {
  const nodeList = sortedEntries(nodes);
  const guestList = sortedNumeric(guests);
  const sameMembers =
    sameKeys(
      sortedEntries(oldNodes).map(([k]) => k),
      nodeList.map(([k]) => k),
    ) &&
    sameKeys(
      sortedNumeric(oldGuests).map(([k]) => k),
      guestList.map(([k]) => k),
    );
  if (!sameMembers) return [{ kind: "Snapshot" }];
  const events: Event[] = [];
  for (const [name, node] of nodeList) {
    if (!deepEqual(oldNodes.get(name), node)) events.push({ kind: "Node", node: clone(node) });
  }
  for (const [vmid, guest] of guestList) {
    if (!deepEqual(oldGuests.get(vmid), guest)) events.push({ kind: "Guest", guest: clone(guest) });
  }
  return events;
}

function mergeSlow(hostLive: HostLive, slow: Slow): void {
  if (slow.ha !== null) {
    hostLive.extras.ha = slow.ha.map((entry) => ({
      id: entry.id,
      type: entry.type ?? null,
      node: entry.node != null ? hostLive.nodeId(entry.node) : null,
      sid: entry.sid ?? null,
      status: entry.status ?? null,
      state: entry.state ?? null,
    }));
  }
  if (slow.pools.size > 0) {
    hostLive.extras.pools ??= new Map();
    const pools = hostLive.extras.pools;
    for (const [node, entries] of slow.pools) {
      const id = `${hostLive.name}/${node}`;
      pools.set(
        node,
        entries.map((pool) => ({
          node: id,
          name: pool.name,
          health: pool.health ?? null,
          size: pool.size ?? null,
          alloc: pool.alloc ?? null,
          free: pool.free ?? null,
          frag: pool.frag ?? null,
        })),
      );
    }
  }
  for (const [node, rate] of slow.net) {
    hostLive.extras.net.set(node, [rate[0], rate[1]]);
  }
  if (slow.backups !== null) {
    hostLive.extras.failed_backups = failedBackups(hostLive, slow.backups);
  }
}

function mergeSlower(hostLive: HostLive, slower: Slower): void {
  if (slower.disks.size > 0) {
    hostLive.extras.disks ??= new Map();
    const disks = hostLive.extras.disks;
    for (const [node, entries] of slower.disks) {
      const id = `${hostLive.name}/${node}`;
      disks.set(
        node,
        entries.map((disk) => ({
          node: id,
          devpath: disk.devpath,
          model: disk.model ?? null,
          serial: disk.serial ?? null,
          type: disk.type ?? null,
          size: disk.size ?? null,
          health: disk.health ?? null,
          wearout: disk.wearout ?? null,
          used: disk.used ?? null,
        })),
      );
    }
  }
  for (const [node, count] of slower.updates) {
    hostLive.extras.updates.set(node, count);
  }
}

/// `Option<u64>` order: `None` first.
function optLess(a: bigint | null, b: bigint | null): boolean {
  if (a === null) return b !== null;
  if (b === null) return false;
  return a < b;
}

/// Backups whose latest run on their node failed. A run that ended with warnings counts as done.
function failedBackups(hostLive: HostLive, tasks: readonly TaskEntry[]): Found[] {
  const latest = new Map<string, [string, string, TaskEntry]>();
  for (const task of tasks) {
    if (task.type !== "vzdump" || task.status == null) continue;
    const id = task.id ?? "";
    const key = JSON.stringify([task.node, id]);
    const seen = latest.get(key);
    if (seen === undefined || optLess(seen[2].starttime ?? null, task.starttime ?? null)) {
      latest.set(key, [task.node, id, task]);
    }
  }
  const ordered = [...latest.values()].toSorted(
    (a, b) => byKey(a[0], b[0]) || byKey(a[1], b[1]),
  );
  const found: Found[] = [];
  for (const [node, id, task] of ordered) {
    const status = task.status ?? null;
    if (status === null) continue;
    if (status === "OK" || status.startsWith("WARNINGS")) continue;
    const [target, what] =
      id === ""
        ? [`node:${hostLive.nodeId(node)}`, `The backup job on ${node}`]
        : [`guest:${hostLive.name}/${id}`, `The backup of ${id} on ${node}`];
    found.push({
      kind: "backup_failed",
      severity: "warning",
      target,
      message: `${what} failed: ${status}`,
    });
  }
  return found;
}

function share(used: bigint | null, total: bigint | null): number | null {
  if (used !== null && total !== null && total > 0n) return float(used) / float(total);
  return null;
}

/// `format!("{:.0}", x)`: the nearest whole number, ties to even.
function fixed0(x: number): string {
  const floor = Math.floor(x);
  if (x - floor === 0.5) {
    const even = floor % 2 === 0 ? floor : floor + 1;
    return Object.is(even, -0) ? "-0" : String(even);
  }
  const text = x.toFixed(0);
  return x < 0 && text === "0" ? "-0" : text;
}

function percent(fraction: number): string {
  return `${fixed0(fraction * 100.0)}%`;
}

function nodeFindings(host: HostLive, thresholds: Thresholds): Found[] {
  const found: Found[] = [];
  for (const node of sortedValues(host.nodes)) {
    const target = `node:${node.id}`;
    if (node.status === "offline") {
      found.push({
        kind: "node_offline",
        severity: "critical",
        target,
        message: `${node.name} is offline`,
      });
      continue;
    }
    if (node.cpu !== null && node.cpu >= thresholds.cpu) {
      found.push({
        kind: "cpu_high",
        severity: "warning",
        target,
        message: `${node.name} CPU at ${percent(node.cpu)}`,
      });
    }
    const mem = share(node.mem_used, node.mem_total);
    if (mem !== null && mem >= thresholds.mem) {
      found.push({
        kind: "mem_high",
        severity: "warning",
        target,
        message: `${node.name} memory at ${percent(mem)}`,
      });
    }
  }
  return found;
}

function storageFindings(host: HostLive, thresholds: Thresholds): Found[] {
  const sharedSeen = new Set<string>();
  const found: Found[] = [];
  for (const s of host.storage) {
    if (s.shared) {
      if (sharedSeen.has(s.name)) continue;
      sharedSeen.add(s.name);
    }
    const full = share(s.used, s.total);
    if (full === null || !(full >= thresholds.storage)) continue;
    const place = s.shared ? (host.cluster ?? host.name) : afterSlash(s.node);
    found.push({
      kind: "storage_full",
      severity: "warning",
      target: `storage:${s.id}`,
      message: `Storage ${s.name} on ${place} is ${percent(full)} full`,
    });
  }
  return found;
}

function asciiUpper(text: string): string {
  return text.replace(/[a-z]/g, (c) => c.toUpperCase());
}

function diskFindings(disks: Map<string, Disk[]>): Found[] {
  const found: Found[] = [];
  for (const [node, list] of sortedEntries(disks)) {
    for (const disk of list) {
      const health = asciiUpper(disk.health ?? "");
      const target = `disk:${disk.node}:${disk.devpath}`;
      if (!["", "PASSED", "OK", "UNKNOWN"].includes(health)) {
        found.push({
          kind: "disk_failing",
          severity: "critical",
          target,
          message: `SMART says ${disk.devpath} on ${node} is failing: ${health}`,
        });
        continue;
      }
      const left = disk.wearout;
      if (left === null || left > WEAROUT_LEFT) continue;
      found.push({
        kind: "disk_failing",
        severity: "warning",
        target,
        message: `${disk.devpath} on ${node} has ${left}% of its rated life left`,
      });
    }
  }
  return found;
}

function poolFindings(pools: Map<string, Pool[]>): Found[] {
  const found: Found[] = [];
  for (const [node, list] of sortedEntries(pools)) {
    for (const pool of list) {
      const health = pool.health ?? "UNKNOWN";
      if (health === "ONLINE") continue;
      const severity: Severity = health === "DEGRADED" ? "warning" : "critical";
      found.push({
        kind: "zfs_degraded",
        severity,
        target: `pool:${pool.node}/${pool.name}`,
        message: `ZFS pool ${pool.name} on ${node} is ${health}`,
      });
    }
  }
  return found;
}

/// The alert conditions of `host` now, and which kinds its data lets the rules judge.
export function look(host: HostLive, thresholds: Thresholds): Look {
  const kinds = new Set<AlertKind>(["host_unreachable"]);
  const found: Found[] = [];
  const reach = host.reach;
  if (reach.kind === "Pending") {
    return { kinds: new Set(), found: [] };
  }
  if (reach.kind === "Unreachable") {
    const what =
      reach.code === "token_invalid"
        ? "refuses the monitoring token"
        : reach.code === "fingerprint_mismatch"
          ? "shows another certificate"
          : "cannot be read";
    found.push({
      kind: "host_unreachable",
      severity: "critical",
      target: `host:${host.id}`,
      message: `${host.name} ${what}: ${reach.error}`,
    });
    return { kinds, found };
  }
  for (const kind of ["node_offline", "cpu_high", "mem_high", "storage_full", "quorum_lost"] as const) {
    kinds.add(kind);
  }
  found.push(...nodeFindings(host, thresholds));
  found.push(...storageFindings(host, thresholds));
  if (host.cluster !== null && host.quorate === false) {
    found.push({
      kind: "quorum_lost",
      severity: "critical",
      target: `cluster:${host.name}`,
      message: `Cluster ${host.name} lost quorum`,
    });
  }
  if (host.extras.disks !== null) {
    kinds.add("disk_failing");
    found.push(...diskFindings(host.extras.disks));
  }
  if (host.extras.pools !== null) {
    kinds.add("zfs_degraded");
    found.push(...poolFindings(host.extras.pools));
  }
  if (host.extras.failed_backups !== null) {
    kinds.add("backup_failed");
    found.push(...clone(host.extras.failed_backups));
  }
  return { kinds, found };
}

function overviewOf(hosts: HostLive[], alerts: Alert[], updatedAt: string | null): Overview {
  const clusters: ClusterSummary[] = [];
  const nodes: Node[] = [];
  const totals: Totals = {
    cpu_used: 0.0,
    cpu_total: 0,
    mem_used: 0n,
    mem_total: 0n,
    disk_used: 0n,
    disk_total: 0n,
    guests_running: 0,
    guests_total: 0,
  };
  for (const host of hosts) {
    const hostNodes = sortedValues(host.nodes);
    const online = hostNodes.filter((n) => n.status === "online").length;
    clusters.push({
      id: host.name,
      host_id: host.id,
      name: host.cluster ?? host.name,
      standalone: host.cluster === null,
      quorate: host.reach.kind === "Ok" ? host.quorate : null,
      nodes_total: sat(hostNodes.length),
      nodes_online: sat(online),
    });
    for (const node of hostNodes) {
      const cpus = node.cpus ?? 0;
      totals.cpu_total = (totals.cpu_total + cpus) >>> 0;
      totals.cpu_used += (node.cpu ?? 0.0) * cpus;
      totals.mem_used = addU64(totals.mem_used, node.mem_used ?? 0n);
      totals.mem_total = addU64(totals.mem_total, node.mem_total ?? 0n);
      nodes.push(clone(node));
    }
    const sharedSeen = new Set<string>();
    for (const s of host.storage) {
      if (s.shared) {
        if (sharedSeen.has(s.name)) continue;
        sharedSeen.add(s.name);
      }
      totals.disk_used = addU64(totals.disk_used, s.used ?? 0n);
      totals.disk_total = addU64(totals.disk_total, s.total ?? 0n);
    }
    totals.guests_total = (totals.guests_total + sat(host.guests.size)) >>> 0;
    totals.guests_running =
      (totals.guests_running + sat([...host.guests.values()].filter((g) => g.status === "running").length)) >>> 0;
  }
  return { clusters, nodes, totals, alerts, updated_at: updatedAt };
}

