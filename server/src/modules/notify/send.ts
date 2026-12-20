import { type AppState, type Db, logger, type Sql, settings, string } from "../../core/index.ts";
import * as apns from "./apns.ts";
import { Live, publish } from "./hub.ts";
import { type Device, type InboxItem, Kind, type Notification, preferencesAllows } from "./model.ts";
import { apnsPayload } from "./payload.ts";
import { active } from "./quiet.ts";
import * as store from "./store.ts";

const log = logger("omz_notify::send");

/** Module id, also the prefix of its permissions (`ID` of lib.rs; index.ts re-exports it). */
export const ID = "notify";

/** What happened to one device. */
export const Delivery = {
  Sent: "sent",
  /** Apple refused the token as dead, so the device was removed. */
  Removed: "removed",
  Failed: "failed",
  /** Apple push is not set up on this server. */
  NotConfigured: "not_configured",
} as const;
export type Delivery = (typeof Delivery)[keyof typeof Delivery];

/** Keys in wire order. */
export interface DeviceResult {
  device_id: string;
  name: string | null;
  result: Delivery;
  /** Apple's HTTP status, when it answered. */
  status: number | null;
  /** Apple's reason, such as `BadDeviceToken`. */
  reason: string | null;
}

/** Whether module `id` is there and enabled: `state.module(id).is_some_and(|m| m.state().is_enabled())`. */
export function moduleEnabled(state: AppState, id: string): boolean {
  return state.module(id)?.isEnabled() ?? false;
}

/**
 * Notifies `person`: writes the inbox row, tells their open apps and pushes to their devices.
 * Returns the inbox row, or `undefined` when the module is off or the row cannot be written.
 * Pushing runs in the background and never fails the caller.
 */
export async function send(
  state: AppState,
  person: string,
  notification: Notification,
): Promise<InboxItem | undefined> {
  if (!moduleEnabled(state, ID)) {
    return undefined;
  }
  let recorded: [InboxItem, number];
  try {
    recorded = await record(state, person, notification);
  } catch (error) {
    log.warn("cannot record a notification", { error: String(error), person, kind: notification.kind });
    return undefined;
  }
  const [item, unread] = recorded;
  background(state, async (signal) => {
    try {
      const results = await push(state, person, item.id, notification, unread, signal);
      log.debug("pushed", { person, results });
    } catch (error) {
      if (signal.aborted) {
        log.debug("push cancelled by the server's stop", { person });
      } else {
        log.warn("push failed", { error: String(error), person });
      }
    }
  });
  return item;
}

/**
 * How long [`stop`] waits for background work, all of it together, before it cancels what is left.
 * Server stop stays well under a second with a push hung on Apple.
 */
export const STOP_GRACE_MS = 400;

/** The reason background work is cancelled with when [`stop`]'s grace runs out. */
const STOPPED = new DOMException("the server is stopping", "AbortError");

/** Work the module started without a caller waiting on it, as Rust's `tokio::spawn`ed tasks. */
class Background {
  readonly running = new Set<Promise<void>>();
  readonly cancel = new AbortController();
  /// The pool whose close already ends this work first.
  hooked: Db | null = null;
}

const BACKGROUND = Symbol("omz_notify::background");

function backgroundOf(state: AppState): Background {
  return state.extension(BACKGROUND, () => new Background());
}

/**
 * Runs `work` without waiting for it, tracked so [`stop`] can let it finish before the database closes.
 * `work` must catch its own errors, and must stop touching the database once `signal` aborts.
 * After a stop, `signal` is aborted from the start.
 */
export function background(state: AppState, work: (signal: AbortSignal) => Promise<void>): void {
  const tasks = backgroundOf(state);
  const db = state.dbIfAttached();
  if (db !== undefined && tasks.hooked !== db) {
    // Whoever closes the pool (the server's stop, a test) lets this work end first.
    db.beforeClose(() => stop(state));
    tasks.hooked = db;
  }
  const task: Promise<void> = work(tasks.cancel.signal)
    .catch((error: unknown) => log.warn("background work failed", { error: String(error) }))
    .finally(() => tasks.running.delete(task));
  tasks.running.add(task);
}

/**
 * The module's part of the server's stop: waits up to `graceMs` (one deadline for all of it) for pushes and other
 * background work, then cancels what is left and returns. Call it before the database closes.
 * Work cancelled here ends without touching the database again and logs at debug only.
 */
export async function stop(state: AppState, graceMs = STOP_GRACE_MS): Promise<void> {
  const tasks = backgroundOf(state);
  const end = Date.now() + graceMs;
  while (tasks.running.size > 0) {
    const left = end - Date.now();
    if (left <= 0) {
      break;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceOver = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, left);
    });
    await Promise.race([Promise.allSettled(tasks.running), graceOver]);
    clearTimeout(timer);
  }
  tasks.cancel.abort(STOPPED);
}

/** The name People shows for `person`, else their email, else "Someone", for notification titles. */
export async function nameOf(state: AppState, person: string): Promise<string> {
  const pool = state.dbIfAttached()?.sql;
  if (pool !== undefined) {
    const found = await store.person(pool, person);
    if (found !== undefined) {
      return found.name;
    }
  }
  try {
    const membership = await state.membership(person);
    if (membership.email !== "") {
      return membership.email;
    }
  } catch {
    // Falls through to "Someone".
  }
  return "Someone";
}

/** The person People lists with `email`, matched without regard to case. */
export async function personByEmail(state: AppState, email: string): Promise<string | undefined> {
  const pool = state.dbIfAttached()?.sql;
  if (pool === undefined) {
    return undefined;
  }
  return store.personByEmail(pool, email);
}

/** Writes the inbox row and publishes it and the new unread count; returns both. */
export async function record(
  state: AppState,
  person: string,
  notification: Notification,
): Promise<[InboxItem, number]> {
  const pool = state.db().sql;
  const actor = notification.actor !== null ? await store.person(pool, notification.actor) : undefined;
  const item = await store.insertInbox(pool, person, notification, actor);
  const unread = await store.unreadCount(pool, person);
  publish(person, Live.Notification(item));
  publish(person, Live.Unread(unread));
  return [item, unread];
}

/**
 * Pushes inbox row `id` to every device of `person`, unless their preferences or quiet hours hold it back.
 * Aborting `signal` cancels the push: it throws the signal's reason and leaves the database alone from then on.
 */
export async function push(
  state: AppState,
  person: string,
  id: string,
  notification: Notification,
  badge: number,
  signal?: AbortSignal,
): Promise<DeviceResult[]> {
  // Each step checks `signal` before it touches the database: a cancelled push throws its reason instead.
  const live = (): void => signal?.throwIfAborted();
  live();
  const pool = state.db().sql;
  if (await heldBack(pool, person, notification.kind)) {
    return [];
  }
  live();
  const devices = await store.devices(pool, person);
  if (devices.length === 0) {
    return [];
  }
  live();
  const stored = await apns.stored(pool);
  live();
  const signer = await apns.signer(pool, stored);
  if (signer === null) {
    return devices.map(notConfigured);
  }
  const bearer = await apns.makeProviderToken(signer, Math.floor(Date.now() / 1000));
  live();
  const overrideUrl = await settings.get(pool, apns.URL_SETTING, string());
  const payload = apnsPayload(id, notification, badge);
  const client = apns.client();
  const results: DeviceResult[] = [];
  for (const device of devices) {
    live();
    const base = apns.gateway(overrideUrl, device.environment);
    const outcome = await apns.send(client, {
      base,
      token: device.token,
      topic: device.bundle_id,
      bearer,
      payload,
      signal,
    });
    live();
    results.push(await settle(pool, device, outcome));
  }
  return results;
}

/** Whether the person's preferences or quiet hours keep a push of `kind` in the inbox only. */
async function heldBack(pool: Sql, person: string, kind: Kind): Promise<boolean> {
  if (kind === Kind.Test) {
    return false;
  }
  const preferences = await store.preferences(pool, person);
  const quiet = preferences.quiet_hours !== undefined && active(preferences.quiet_hours, new Date());
  return quiet || !preferencesAllows(preferences, kind);
}

function notConfigured(device: Device): DeviceResult {
  return {
    device_id: device.id,
    name: device.name,
    result: Delivery.NotConfigured,
    status: null,
    reason: null,
  };
}

/** Removes a device whose token Apple called dead. */
async function forget(pool: Sql, device: string, reason: string): Promise<void> {
  log.info("Apple rejected the device token; removing the device", { device, reason });
  await store.forgetDevice(pool, device);
}

/** Records what Apple said about `device`, forgetting it when its token is dead. */
async function settle(pool: Sql, device: Device, outcome: apns.Outcome): Promise<DeviceResult> {
  let result: Delivery;
  let status: number | null;
  let reason: string | null;
  switch (outcome.type) {
    case "sent":
      [result, status, reason] = [Delivery.Sent, 200, null];
      break;
    case "gone":
      await forget(pool, device.id, outcome.reason);
      [result, status, reason] = [Delivery.Removed, outcome.status, outcome.reason];
      break;
    case "failed":
      log.warn("push failed", { device: device.id, status: outcome.status, reason: outcome.reason });
      [result, status, reason] = [Delivery.Failed, outcome.status, outcome.reason];
      break;
  }
  return { device_id: device.id, name: device.name, result, status, reason };
}
