// The app's native plugin (app/src-tauri/plugins/native): push notifications, the Face ID guarded
// keychain secret, haptics and omegastarzero:// links. Everything is a no-op off the iPhone app.

import { addPluginListener, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { inTauri } from "../api/tauri";

export type Permission = "prompt" | "denied" | "granted" | "provisional";

export interface PushState {
  permission: Permission;
  token: string | null;
  environment: "sandbox" | "production";
  bundleId: string;
  deviceName: string;
}

/** A notification tap or action button the system handed to the app. */
export interface PendingAction {
  id: string;
  action: "open" | "reply" | "read" | "approve" | "deny" | "dismiss" | string;
  text: string | null;
  /** The notification payload as JSON text. */
  payload: string;
}

export interface BiometricState {
  available: boolean;
  kind: "faceID" | "touchID" | "opticID" | "none";
}

export type Haptic = "success" | "warning" | "error" | "selection" | "light" | "medium";

/** Whether this is the iPhone (or iPad) app rather than the web or desktop app. */
export function isIos(): boolean {
  if (!inTauri()) return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/**
 * A server path the native app's web view can load directly (plugin remote entries and their chunks):
 * the `omzserver` scheme fetches it from the paired server. The path unchanged on the web.
 */
export function serverAssetUrl(path: string): string {
  if (!inTauri() || !path.startsWith("/")) return path;
  return `${convertFileSrc("", "omzserver")}${path.slice(1)}`;
}

const call = <T>(command: string, args?: Record<string, unknown>): Promise<T> => invoke<T>(`plugin:native|${command}`, args);

type Unlisten = () => void;

async function pluginListener(event: string, handler: (payload: unknown) => void): Promise<Unlisten> {
  const listener = await addPluginListener("native", event, handler);
  return () => void listener.unregister();
}

export const native = {
  pushState: () => call<PushState>("push_state"),
  /** Shows the system prompt the first time, then registers with APNs; answers once the token is known. */
  pushRegister: () => call<PushState>("push_register"),
  pushReset: () => call<void>("push_reset"),
  setBadge: (count: number) => call<void>("push_set_badge", { count }),
  takePending: () => call<PendingAction[]>("push_take_pending"),
  complete: (id: string) => call<void>("push_complete", { id }),
  /** Runs when taps or actions are waiting; take them with `takePending`. */
  onAction: (handler: () => void) => pluginListener("action", () => handler()),
  onReceived: (handler: (payload: string | null) => void) =>
    pluginListener("received", (data) => handler((data as { payload?: string | null }).payload ?? null)),
  onToken: (handler: (state: PushState) => void) => pluginListener("token", (data) => handler(data as PushState)),
  biometricState: () => call<BiometricState>("biometric_state"),
  secretStore: (account: string, secret: string) => call<void>("secret_store", { account, secret }),
  secretHas: async (account: string) => (await call<{ stored: boolean }>("secret_has", { account })).stored,
  secretRead: async (account: string, reason: string) => (await call<{ secret: string }>("secret_read", { account, reason })).secret,
  secretDelete: (account: string) => call<void>("secret_delete", { account }),
  takeOpened: () => call<string[]>("take_opened"),
  /** Runs when omegastarzero:// links arrive; take them with `takeOpened`. */
  onOpened: async (handler: () => void): Promise<Unlisten> => listen("native://opened", () => handler()),
};

/** A short tap of the Taptic Engine on the iPhone; nothing elsewhere. */
export function haptic(kind: Haptic = "light"): void {
  if (isIos()) void call("haptic", { kind }).catch(() => undefined);
}

/** The `code` of a rejected plugin call (`cancelled`, `not_found`, …), or null. */
export function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

/** The message of a rejected plugin call. */
export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}
