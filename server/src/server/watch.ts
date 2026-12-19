//! A value that tasks wait on (the stand-in for `tokio::sync::watch`), and the waits the listeners use:
//! until a domain is as wanted, until the server drains, until a listener has ended.

import { logger } from "../core/index.ts";

const log = logger("omz_server");

/// Stops a subscription.
export type Unsubscribe = () => void;

/// Anything with a current value and change notifications, such as setup's domain and service hosts.
export interface Watchable<T> {
  get(): T;
  subscribe(listener: (value: T) => void): Unsubscribe;
}

/// `tokio::sync::watch`, sender and receivers in one. `send` replaces the value and wakes every waiter;
/// `close` drops the sender, so waits that are not satisfied yet give up.
export class Watch<T> implements Watchable<T> {
  #value: T;
  #closed = false;
  readonly #listeners = new Set<(value: T) => void>();
  readonly #onClose = new Set<() => void>();

  constructor(value: T) {
    this.#value = value;
  }

  /// The current value (`borrow().clone()`).
  get(): T {
    return this.#value;
  }

  /// Replaces the value and tells every subscriber (`send_replace`); answers the value it replaced.
  send(value: T): T {
    const old = this.#value;
    this.#value = value;
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(value);
      } catch (error) {
        log.warn("a watch listener failed", { error: describe(error) });
      }
    }
    return old;
  }

  /// Calls `listener` with every later value.
  subscribe(listener: (value: T) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /// Drops the sender: waits that are not satisfied yet resolve false, later ones too.
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const wake of Array.from(this.#onClose)) wake();
    this.#onClose.clear();
  }

  /// Whether the sender is gone.
  isClosed(): boolean {
    return this.#closed;
  }

  /// `wait_for(wanted)`: true once the value is as wanted (at once when it already is);
  /// false when the sender is gone first.
  waitFor(wanted: (value: T) => boolean, signal?: AbortSignal): Promise<boolean> {
    return waitFor(this, wanted, signal);
  }

  /// Runs `wake` when the sender goes; answers how to stop that.
  onClose(wake: () => void): Unsubscribe {
    if (this.#closed) {
      wake();
      return () => {};
    }
    this.#onClose.add(wake);
    return () => {
      this.#onClose.delete(wake);
    };
  }
}

/// `wait_for` on any watchable: true once its value is as wanted; false when a [`Watch`]'s sender is gone first.
/// An aborted `signal` ends the wait with false and drops the subscription, as dropping the future did.
export function waitFor<T>(watch: Watchable<T>, wanted: (value: T) => boolean, signal?: AbortSignal): Promise<boolean> {
  if (wanted(watch.get())) return Promise.resolve(true);
  if (watch instanceof Watch && watch.isClosed()) return Promise.resolve(false);
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stops: Unsubscribe[] = [];
    const finish = (reached: boolean): void => {
      for (const stop of stops) stop();
      signal?.removeEventListener("abort", onAbort);
      resolve(reached);
    };
    const onAbort = (): void => finish(false);
    stops.push(
      watch.subscribe((value) => {
        if (wanted(value)) finish(true);
      }),
    );
    if (watch instanceof Watch) stops.push(watch.onClose(() => finish(false)));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/// Waits until the domain is as `wanted`; false when the domain's sender is gone.
export function until<T>(domain: Watchable<T>, wanted: (value: T) => boolean, signal?: AbortSignal): Promise<boolean> {
  return waitFor(domain, wanted, signal);
}

/// Returns once the server drains. Never returns when the drain's sender is gone first.
export async function stopped(stopping: Watchable<boolean>, signal?: AbortSignal): Promise<void> {
  if (!(await waitFor(stopping, (stop) => stop, signal))) {
    if (signal === undefined) await new Promise<never>(() => {});
    else await aborted(signal);
  }
}

/// Waits until the domain is as `wanted`. False when the server drains first, or when the domain's sender is gone.
export async function changesTo<T>(
  domain: Watchable<T>,
  wanted: (value: T) => boolean,
  stopping: Watchable<boolean>,
): Promise<boolean> {
  const done = new AbortController();
  try {
    return await Promise.race([
      until(domain, wanted, done.signal),
      stopped(stopping, done.signal).then(() => false),
    ]);
  } finally {
    done.abort();
  }
}

/// Waits for a listener's task to end; a failure is logged, not thrown.
export async function joined(server: Promise<unknown>): Promise<void> {
  try {
    await server;
  } catch (error) {
    log.warn("a listener failed", { error: describe(error) });
  }
}

/// Whether an optional value is set (`Option::is_some`).
export function isSome<T>(value: T | undefined | null): boolean {
  return value !== undefined && value !== null;
}

/// Whether an optional value is unset (`Option::is_none`).
export function isNone<T>(value: T | undefined | null): boolean {
  return value === undefined || value === null;
}

/// Resolves when `signal` aborts.
function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
