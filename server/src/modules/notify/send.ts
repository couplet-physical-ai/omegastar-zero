import { type AppState, logger, type Sql, settings, string } from "../../core/index.ts";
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
  void push(state, person, item.id, notification, unread).then(
    (results) => log.debug("pushed", { person, results }),
    (error: unknown) => log.warn("push failed", { error: String(error), person }),
  );
  return item;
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

/** Pushes inbox row `id` to every device of `person`, unless their preferences or quiet hours hold it back. */
export async function push(
  state: AppState,
  person: string,
  id: string,
  notification: Notification,
  badge: number,
): Promise<DeviceResult[]> {
  const pool = state.db().sql;
  if (await heldBack(pool, person, notification.kind)) {
    return [];
  }
  const devices = await store.devices(pool, person);
  if (devices.length === 0) {
    return [];
  }
  const stored = await apns.stored(pool);
  const signer = await apns.signer(pool, stored);
  if (signer === null) {
    return devices.map(notConfigured);
  }
  const bearer = await apns.makeProviderToken(signer, Math.floor(Date.now() / 1000));
  const overrideUrl = await settings.get(pool, apns.URL_SETTING, string());
  const payload = apnsPayload(id, notification, badge);
  const client = apns.client();
  const results: DeviceResult[] = [];
  for (const device of devices) {
    const base = apns.gateway(overrideUrl, device.environment);
    const outcome = await apns.send(client, {
      base,
      token: device.token,
      topic: device.bundle_id,
      bearer,
      payload,
    });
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
