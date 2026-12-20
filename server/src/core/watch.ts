//! A value that tasks wait on (the stand-in for `tokio::sync::watch`), and the waits the listeners use:
//! until a domain is as wanted, until the server drains, until a listener has ended.
//! A [`Watch`] keeps its value in an rxjs `BehaviorSubject`.

import { BehaviorSubject, filter, firstValueFrom, fromEvent, map, Observable, skip, takeUntil } from "rxjs";

import { logger } from "./log.ts";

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
  readonly #subject: BehaviorSubject<T>;
  #closed = false;

  constructor(value: T) {
    this.#subject = new BehaviorSubject(value);
  }

  /// The current value (`borrow().clone()`).
  get(): T {
    return this.#subject.getValue();
  }

  /// Replaces the value and tells every subscriber (`send_replace`); answers the value it replaced.
  /// Once the sender is gone the value still changes, but nobody hears of it.
  send(value: T): T {
    const old = this.#subject.getValue();
    this.#subject.next(value);
    return old;
  }

  /// Calls `listener` with every later value. A listener that throws is logged and the others still run.
  subscribe(listener: (value: T) => void): Unsubscribe {
    const subscription = this.#subject.pipe(skip(1)).subscribe((value) => {
      try {
        listener(value);
      } catch (error) {
        log.warn("a watch listener failed", { error: describe(error) });
      }
    });
    return () => subscription.unsubscribe();
  }

  /// Drops the sender: waits that are not satisfied yet resolve false, later ones too.
  close(): void {
    this.#closed = true;
    this.#subject.complete();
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

  /// Runs `wake` when the sender goes, at once when it is gone already; answers how to stop that.
  onClose(wake: () => void): Unsubscribe {
    const subscription = this.#subject.subscribe({ complete: wake });
    return () => subscription.unsubscribe();
  }
}

/// `wait_for` on any watchable: true once its value is as wanted; false when a [`Watch`]'s sender is gone first.
/// An aborted `signal` ends the wait with false and drops the subscription, as dropping the future did.
export function waitFor<T>(watch: Watchable<T>, wanted: (value: T) => boolean, signal?: AbortSignal): Promise<boolean> {
  if (wanted(watch.get())) return Promise.resolve(true);
  if (watch instanceof Watch && watch.isClosed()) return Promise.resolve(false);
  if (signal?.aborted === true) return Promise.resolve(false);
  let reached = changes(watch).pipe(filter(wanted));
  if (signal !== undefined) reached = reached.pipe(takeUntil(fromEvent(signal, "abort")));
  return firstValueFrom(reached.pipe(map(() => true)), { defaultValue: false });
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

/// The later values of `watch`. The stream ends when a [`Watch`]'s sender goes.
function changes<T>(watch: Watchable<T>): Observable<T> {
  return new Observable<T>((subscriber) => {
    const unsubscribe = watch.subscribe((value) => subscriber.next(value));
    const unwatch = watch instanceof Watch ? watch.onClose(() => subscriber.complete()) : () => {};
    return () => {
      unsubscribe();
      unwatch();
    };
  });
}

/// Resolves when `signal` aborts.
function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
