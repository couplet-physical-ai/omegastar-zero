// Axum drops a handler's future on disconnect.
// That stops every ERP call, command, and poll wait it contains.
// Hono keeps the handler running, so each request uses `c.req.raw.signal`.
// Frappe fetches, ERP pod commands, and poll waits receive the signal.
// Rust's `tokio::spawn` tasks, such as installation, run detached. They continue after disconnect.

import { AsyncLocalStorage } from "node:async_hooks";

import type { MiddlewareHandler } from "hono";

import type { OmzEnv } from "../../core/index.ts";

const scope = new AsyncLocalStorage<AbortSignal>();

/** Runs every handler after it inside its request's signal. */
export const withRequestSignal: MiddlewareHandler<OmzEnv> = (c, next) => scope.run(c.req.raw.signal, next);

/** Runs `work` inside `signal`, as a handler runs inside its request's. */
export function within<T>(signal: AbortSignal, work: () => T): T {
  return scope.run(signal, work);
}

/** The signal of the request the current work serves; `undefined` outside a request or in detached work. */
export function requestSignal(): AbortSignal | undefined {
  return scope.getStore();
}

/** Runs `work` apart from the current request, as `tokio::spawn` did: the client going away does not stop it. */
export function detached<T>(work: () => T): T {
  return scope.exit(work);
}

/** Waits `ms`; stops at once, with the request's reason, when the current request is cancelled. */
export function sleep(ms: number): Promise<void> {
  const signal = requestSignal();
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
