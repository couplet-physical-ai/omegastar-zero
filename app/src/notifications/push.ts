// Push notifications on the iPhone.
// This registers the device with the server and carries out taps and action buttons.
// It keeps the badge on the unread count, follows omegastarzero:// links,
// and unregisters on sign-out.

import { haptic, type PendingAction, type PushState } from "../mobile/native";
import { type ActionDeps, runAction } from "./actions";
import type { NotifyClient } from "./api";

/** The part of the native plugin push needs (tests pass a fake). */
export interface PushBridge {
  pushState(): Promise<PushState>;
  pushRegister(): Promise<PushState>;
  pushReset(): Promise<void>;
  setBadge(count: number): Promise<void>;
  takePending(): Promise<PendingAction[]>;
  complete(id: string): Promise<void>;
  takeOpened(): Promise<string[]>;
  onAction(handler: () => void): Promise<() => void>;
  onReceived(handler: (payload: string | null) => void): Promise<() => void>;
  onToken(handler: (state: PushState) => void): Promise<() => void>;
  onOpened(handler: () => void): Promise<() => void>;
}

export interface StoredDevice {
  id: string;
  token: string;
}

export const DEVICE_KEY = "omz.notify.device";

export function storedDevice(): StoredDevice | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "null");
    if (typeof value === "object" && value !== null && "id" in value && "token" in value) {
      const { id, token } = value as { id: unknown; token: unknown };
      if (typeof id === "string" && typeof token === "string") return { id, token };
    }
  } catch {
    return null;
  }
  return null;
}

export interface PushDeps {
  bridge: PushBridge;
  client: NotifyClient;
  actions: ActionDeps;
  /** Reloads the inbox, e.g. when a notification arrives while the app is open. */
  refresh(): void;
}

export interface PushStatus {
  state: PushState | null;
  device: StoredDevice | null;
  error: string | null;
}

const describe = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error ? String((error as { message: unknown }).message) : String(error);

export class PushRuntime {
  private readonly deps: PushDeps;
  private unlisten: Array<() => void> = [];
  private started = false;
  private generation = 0;
  private draining: Promise<void> = Promise.resolve();
  private status: PushStatus = { state: null, device: storedDevice(), error: null };
  private readonly listeners = new Set<() => void>();

  constructor(deps: PushDeps) {
    this.deps = deps;
  }

  readonly getStatus = (): PushStatus => this.status;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setStatus(patch: Partial<PushStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const listener of this.listeners) listener();
  }

  /**
   * Listens for taps, actions, links and token changes, and handles what is already waiting.
   * It registers again when permission was given before, since the token can change between runs.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    const { bridge } = this.deps;
    const unlisten = await Promise.all([
      bridge.onAction(() => void this.drain()),
      bridge.onReceived(() => this.deps.refresh()),
      bridge.onToken((state) => void this.register(state)),
      bridge.onOpened(() => void this.followLinks()),
    ]);
    if (generation !== this.generation) {
      for (const stop of unlisten) stop();
      return;
    }
    this.unlisten = unlisten;
    await this.followLinks();
    await this.drain();
    const state = await bridge.pushState();
    this.setStatus({ state });
    if (state.permission === "granted" || state.permission === "provisional") await this.enable();
  }

  stop(): void {
    for (const unlisten of this.unlisten) unlisten();
    this.unlisten = [];
    this.started = false;
    this.generation += 1;
  }

  /** Asks for permission if needed and registers this device; the answer shows in `getStatus`. */
  async enable(): Promise<PushState | null> {
    try {
      const state = await this.deps.bridge.pushRegister();
      this.setStatus({ state, error: null });
      await this.register(state);
      return state;
    } catch (error) {
      this.setStatus({ error: describe(error) });
      return null;
    }
  }

  async register(state: PushState): Promise<void> {
    if (!state.token) return;
    try {
      const device = await this.deps.client.registerDevice({
        platform: "ios",
        token: state.token,
        bundle_id: state.bundleId,
        environment: state.environment,
        name: state.deviceName,
      });
      const stored = { id: device.id, token: state.token };
      localStorage.setItem(DEVICE_KEY, JSON.stringify(stored));
      this.setStatus({ state, device: stored, error: null });
    } catch (error) {
      this.setStatus({ error: describe(error) });
    }
  }

  /** Takes the waiting taps and actions one at a time, in order, and lets the system know each is done. */
  drain(): Promise<void> {
    this.draining = this.draining.then(async () => {
      const pending = await this.deps.bridge.takePending().catch(() => []);
      for (const action of pending) {
        const outcome = await runAction(action, this.deps.actions);
        if (action.action !== "open") haptic(outcome.ok ? "success" : "error");
        await this.deps.bridge.complete(action.id).catch(() => undefined);
      }
      // Actions taken from the lock screen changed the inbox while the app was away.
      if (pending.length > 0) this.deps.refresh();
    });
    return this.draining;
  }

  async followLinks(): Promise<void> {
    const paths = await this.deps.bridge.takeOpened().catch(() => []);
    const last = paths[paths.length - 1];
    if (last) this.deps.actions.navigate(last);
  }

  setBadge(count: number): void {
    void this.deps.bridge.setBadge(count).catch(() => undefined);
  }

  /** Removes this device from the server, then clears the badge and the delivered notifications. */
  async signOut(): Promise<void> {
    const device = storedDevice();
    if (device) await this.deps.client.removeDevice(device.id).catch(() => undefined);
    localStorage.removeItem(DEVICE_KEY);
    this.stop();
    await this.deps.bridge.pushReset().catch(() => undefined);
    this.setStatus({ device: null, state: null });
  }
}
