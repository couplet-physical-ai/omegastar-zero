// The poll loop inside the daemon.
// Every `poll_s` seconds it reads every enrolled host, updates the in-memory snapshot,
// runs the alert rules and tells the people who hold `proxmox:admin`.

import {
  type AppState,
  type Executor,
  type WeakAppState,
  logger,
  nowTimestamp,
  sortKeys,
  timestampMicros,
} from "../../core/index.ts";
import { Keycloak } from "../identity/index.ts";
import { Kind, Notification, send } from "../notify/index.ts";
import type { Change } from "./alerts.ts";
import * as collect from "./collect.ts";
import * as hosts from "./hosts.ts";
import { ID } from "./index.ts";
import { type Live, type Polled, live } from "./live.ts";
import type { Settings } from "./model.ts";
import type { Conn } from "./pve.ts";
import * as store from "./store.ts";
import type { HostRow } from "./store.ts";

const log = logger("omz_proxmox::poller");

const IDLE_MS = 5_000;
const SLOW_EVERY_S = 60;
const SLOWER_EVERY_S = 900;
/// `last_seen` in the database moves at most this often; the live view has the exact time.
const TOUCH_EVERY_S = 60;

/// Starts the poll loop. It idles while the module is off or the server has no database.
export function start(state: AppState): void {
  void run(state.downgrade());
}

function sleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    // A sleeping poller never keeps the process alive, as a spawned tokio task does not.
    (timer as { unref?: () => void }).unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function run(weak: WeakAppState): Promise<void> {
  const touched: { at: string | null } = { at: null };
  for (;;) {
    let state = weak.upgrade();
    if (state === undefined) return;
    const started = performance.now();
    let every: number;
    try {
      every = await tick(state, touched);
    } catch (error) {
      log.debug("Proxmox poll skipped", { error });
      every = IDLE_MS;
    }
    const shared = live(state);
    state = undefined;
    const rest = Math.max(0, every - (performance.now() - started));
    const timer = sleep(rest);
    const woken = shared.wake.wait();
    await Promise.race([timer.promise, woken.promise]);
    timer.cancel();
    woken.cancel();
  }
}

function enabled(state: AppState): boolean {
  return state.module(ID)?.isEnabled() ?? false;
}

async function tick(state: AppState, touched: { at: string | null }): Promise<number> {
  const shared = live(state);
  if (!enabled(state)) {
    shared.reset();
    return IDLE_MS;
  }
  const pool = state.db().sql;
  if (!shared.restored()) {
    shared.restore(await store.openAlerts(pool));
  }
  const settings = await store.settings(pool);
  const rows = await store.hosts(pool);
  const gone = shared.retain(rows);
  await tell(state, pool, gone, settings);
  const every = settings.poll_s * 1000;
  const budget = Math.max(Math.max(every - 500, 0), 2000);
  await Promise.all(rows.map((row: HostRow) => poll(shared, pool, row, budget)));
  const now = nowTimestamp();
  for (const row of rows) {
    await background(shared, pool, row, now);
  }
  const changes = shared.evaluate(settings.thresholds, now);
  await tell(state, pool, changes, settings);
  if (
    touched.at === null ||
    timestampMicros(now) - timestampMicros(touched.at) >= BigInt(TOUCH_EVERY_S) * 1_000_000n
  ) {
    touched.at = now;
    await remember(shared, pool, rows, now);
  }
  return every;
}

/// The error code and message chain of a failed read.
function failure(error: unknown): { code: string; error: string } {
  const e = error as { code?: unknown; chain?: unknown };
  if (typeof e?.code === "function" && typeof e.chain === "function") {
    return { code: String(e.code()), error: String(e.chain()) };
  }
  return { code: "host_unreachable", error: error instanceof Error ? error.message : String(error) };
}

/// One 5-second read of `row`, cancelled when it takes longer than `budget` (Rust's `timeout` drops it).
async function poll(shared: Live, pool: Executor, row: HostRow, budget: number): Promise<void> {
  let polled: Polled;
  try {
    const conn = await hosts.conn(shared, pool, row);
    const elapsed: Polled = {
      kind: "Err",
      code: "host_unreachable",
      error: `no answer within ${Math.floor(budget / 1000)} seconds`,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    try {
      const read = await collect.fast(conn, controller.signal);
      polled = controller.signal.aborted ? elapsed : { kind: "Ok", fast: read };
    } catch (error) {
      polled = controller.signal.aborted ? elapsed : { kind: "Err", ...failure(error) };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    polled = { kind: "Err", ...failure(error) };
  }
  shared.applyFast(row.id, polled, nowTimestamp());
}

/// Starts the minute and quarter-hour reads of `row` when due, without holding up the poll.
async function background(shared: Live, pool: Executor, row: HostRow, now: string): Promise<void> {
  const [slow, slower] = shared.due(row.id, now, SLOW_EVERY_S * 1000, SLOWER_EVERY_S * 1000);
  if (!slow && !slower) return;
  let conn: Conn;
  try {
    conn = await hosts.conn(shared, pool, row);
  } catch {
    return;
  }
  const nodes = shared.host(row.id)?.online() ?? [];
  const id = row.id;
  void (async () => {
    if (slow) {
      const read = await collect.slow(conn, nodes);
      shared.applySlow(id, read);
    }
    if (slower) {
      const read = await collect.slower(conn, nodes);
      shared.applySlower(id, read);
    }
  })().catch((error: unknown) => log.debug("Proxmox read skipped", { error }));
}

/// Writes when each host was last seen and its last error.
async function remember(shared: Live, pool: Executor, rows: readonly HostRow[], now: string): Promise<void> {
  const reach = shared.reach();
  for (const row of rows) {
    const found = reach.get(row.id);
    if (found === undefined) continue;
    const [how, nodes] = found;
    let seen: string | null;
    let error: string | null;
    if (how.kind === "Ok") {
      seen = now;
      error = null;
    } else if (how.kind === "Unreachable") {
      seen = null;
      error = how.error;
    } else {
      continue;
    }
    try {
      await store.touch(pool, row.id, seen, error, nodes);
    } catch (e) {
      log.debug("cannot record the Proxmox poll", { error: e, host: row.id });
    }
  }
}

/// What a notification about `change` says.
export function notice(change: Change): Notification {
  const alert = change.alert;
  const title = change.kind === "Opened" ? alert.message : `Cleared: ${alert.message}`;
  const body =
    change.kind === "Cleared"
      ? "The condition is over"
      : alert.severity === "critical"
        ? "Critical Proxmox alert"
        : "Proxmox warning";
  return {
    ...Notification.new(Kind.Module, title, body, "/proxmox"),
    thread: `proxmox:${alert.id}`,
    // `json!` builds a serde_json map: keys in sorted order.
    data: sortKeys({ alert_id: alert.id, kind: alert.kind, target: alert.target, severity: alert.severity }),
  };
}

async function holders(kc: Keycloak, role: string): Promise<string[]> {
  try {
    const users = await kc.roleUsers(role);
    return users.map((user: { id: string }) => user.id);
  } catch (error) {
    log.warn("cannot list Proxmox alert recipients", { error, role });
    return [];
  }
}

/// People holding `admin` or `proxmox:admin`.
async function admins(state: AppState): Promise<string[]> {
  let kc: Keycloak;
  try {
    kc = await Keycloak.new(state);
  } catch (error) {
    log.warn("cannot find who to tell about a Proxmox alert", { error });
    return [];
  }
  const people = await holders(kc, "admin");
  people.push(...(await holders(kc, "proxmox:admin")));
  people.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return people.filter((person, i) => i === 0 || people[i - 1] !== person);
}

async function save(pool: Executor, change: Change): Promise<void> {
  try {
    if (change.kind === "Opened") {
      await store.saveAlert(pool, change.host, change.alert);
    } else {
      await store.dropAlert(pool, change.alert.id);
    }
  } catch (error) {
    log.warn("cannot save a Proxmox alert", { error });
  }
}

/// Saves opened and cleared alerts and notifies once for each.
export async function tell(
  state: AppState,
  pool: Executor,
  changes: readonly Change[],
  settings: Settings,
): Promise<void> {
  for (const change of changes) {
    await save(pool, change);
  }
  if (changes.length === 0 || !settings.notify) return;
  const people = await admins(state);
  log.debug("Proxmox alert notices", { changes: changes.length, recipients: people.length });
  for (const change of changes) {
    for (const person of people) {
      await send(state, person, notice(change));
    }
  }
}
