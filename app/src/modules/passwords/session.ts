// Where the unlocked vault lives while the app runs, and the idle lock that drops it.

import { useSyncExternalStore } from "react";

import { api } from "../../api/client";
import { inTauri, tauriTransport } from "../../api/tauri";
import { webTransport } from "../../api/transport";
import { type Http, VaultApi } from "./bitwarden";
import { fromUtf8, utf8 } from "./crypto";
import type { VaultSession } from "./vault";

/** Locks the vault after this long without a key press or click in the app. */
export const IDLE_LOCK_MS = 10 * 60 * 1000;
const DEVICE_KEY = "omz.passwords.device";

/** The vault proxy, through the same transport as the rest of the app (pinned TLS on the desktop). */
const transport = inTauri() ? tauriTransport(() => api.url("")) : webTransport;

export const vaultHttp: Http = async (method, path, headers, body) => {
  const response = await transport.request(method, `/vault${path}`, headers, body === undefined ? undefined : utf8(body));
  return { status: response.status, text: fromUtf8(response.body) };
};

export const newVaultApi = (): VaultApi => new VaultApi(vaultHttp);

/** A stable id for this browser or desktop install, so the vault lists it as one device. */
export function deviceId(): string {
  const stored = localStorage.getItem(DEVICE_KEY);
  if (stored) return stored;
  const id = crypto.randomUUID();
  localStorage.setItem(DEVICE_KEY, id);
  return id;
}

let current: VaultSession | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function lockVault(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  current?.lock();
  current = null;
  notify();
}

/** Restarts the idle countdown; call it on user activity. */
export function touchVault(): void {
  if (!current) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(lockVault, IDLE_LOCK_MS);
}

export function setVault(session: VaultSession): void {
  current = session;
  touchVault();
  notify();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The unlocked vault, or null while locked. */
export function useVault(): VaultSession | null {
  return useSyncExternalStore(subscribe, () => current);
}
