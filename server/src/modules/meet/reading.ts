// What status and room reads show of the meeting pod, read in the background once per server.
// One reading holds the runtime's health, the three HTTP probes and Jicofo's rooms.
// It is read every few seconds while someone looks, and not at all on a server where nobody does.

import type { AppState, Db, SocketAddr } from "../../core/index.ts";
import { type Endpoint, type Health, Runtime } from "../../lib/runtime/index.ts";
import * as live from "./live.ts";
import * as pod from "./pod.ts";
import { COLIBRI, JICOFO, WEB } from "./pod.ts";

/** Between two background readings, in milliseconds. */
const EVERY_MS = 5_000;
/** How long readings go on after the last caller, in milliseconds. */
const IDLE_MS = 60_000;
/** Kept endpoints older than this are read again in the background, in milliseconds. */
const ENDPOINTS_MS = 60_000;
/** The module id, which can be turned off. */
const ID = "meet";

/** The pod as status and room reads show it. */
export interface Reading {
  /** The runtime's view of the pod, `null` when it cannot be asked. */
  health: Health | null;
  /** The web app answers `/`. */
  web: boolean;
  /** The bridge answers `/about/health`. */
  bridge: boolean;
  /** Jicofo's `/stats`; `undefined` when it has no address or no answer. */
  stats: live.Json | undefined;
  /** Participants per room from Jicofo's `/debug?full=true`; `null` when it has no address or no answer. */
  rooms: Map<string, number> | null;
}

/** The address of the port named `name`. */
export function endpoint(list: readonly Endpoint[], name: string): SocketAddr | null {
  return list.find((found) => found.name === name)?.addr ?? null;
}

/** The runtime's view of the pod, or `null` when it cannot be asked. */
export async function health(state: AppState, signal?: AbortSignal): Promise<Health | null> {
  try {
    return await Runtime.fromConfig(state.config()).health(pod.names(), { signal });
  } catch {
    return null;
  }
}

/**
 * Where the daemon reaches the pod's ports, read only: status and room reads never create or change cluster objects.
 * (v0.2.5 re-applied the Service here, so it came back after meetings were turned off.)
 * `undefined` when the runtime cannot be asked, so that answer is not kept.
 */
async function findEndpoints(state: AppState, signal: AbortSignal): Promise<Endpoint[] | undefined> {
  try {
    return await Runtime.fromConfig(state.config()).findEndpoints(pod.names(), { signal });
  } catch {
    return undefined;
  }
}

/**
 * A value read in the background and shared by every caller.
 * The first call after a quiet spell waits for a fresh read.
 * While calls keep coming, the value is read again `everyMs` after the previous read ended.
 * Calls get the latest value. Once nobody has asked for `idleMs`, or `active` says no, the reads stop.
 * Concurrent callers share one read. `invalidate` makes the next call wait for a read that starts after it.
 */
export class Refresher<T> {
  readonly #read: (signal: AbortSignal) => Promise<T>;
  readonly #everyMs: number;
  readonly #idleMs: number;
  readonly #active: () => boolean;
  #last: { value: T } | undefined;
  #pending: { generation: number; promise: Promise<T> } | undefined;
  #generation = 0;
  #asked = Number.NEGATIVE_INFINITY;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #abort = new AbortController();

  constructor(
    read: (signal: AbortSignal) => Promise<T>,
    options: { everyMs: number; idleMs: number; active?: () => boolean },
  ) {
    this.#read = read;
    this.#everyMs = options.everyMs;
    this.#idleMs = options.idleMs;
    this.#active = options.active ?? (() => true);
  }

  /** The latest value: a fresh read when none is current, else the last background read. */
  get(): Promise<T> {
    this.#asked = performance.now();
    return this.#last === undefined ? this.#readNow() : Promise.resolve(this.#last.value);
  }

  /** Forgets the value: the next call waits for a read that starts after this. */
  invalidate(): void {
    this.#generation += 1;
    this.#last = undefined;
  }

  /** Stops the reads and cancels the one in flight; a later call starts again. */
  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.invalidate();
    this.#abort.abort();
    this.#abort = new AbortController();
  }

  #readNow(): Promise<T> {
    const generation = this.#generation;
    if (this.#pending?.generation === generation) {
      return this.#pending.promise;
    }
    const promise = this.#read(this.#abort.signal).then((value) => {
      if (generation === this.#generation) {
        this.#last = { value };
      }
      return value;
    });
    this.#pending = { generation, promise };
    const settled = (): void => this.#settled(generation, promise);
    promise.then(settled, settled);
    return promise;
  }

  /** After a read: the next one comes `everyMs` later, unless the read was invalidated or stopped meanwhile. */
  #settled(generation: number, promise: Promise<T>): void {
    if (this.#pending?.promise === promise) {
      this.#pending = undefined;
    }
    if (generation !== this.#generation) {
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), this.#everyMs);
    // The reads never keep the process alive.
    this.#timer.unref();
  }

  #tick(): void {
    this.#timer = undefined;
    if (performance.now() - this.#asked >= this.#idleMs || !this.#active()) {
      // Quiet: the next caller waits for a fresh read.
      this.#last = undefined;
      return;
    }
    this.#readNow().catch(() => undefined);
  }
}

/**
 * Where the pod's ports are. They change only when meetings are turned on, off or reconfigured.
 * Each of those invalidates them.
 * A value older than {@link ENDPOINTS_MS} is still answered while a fresh one is read.
 */
class Endpoints {
  readonly #state: AppState;
  #kept: { list: Endpoint[]; at: number } | undefined;
  #pending: { generation: number; signal: AbortSignal; promise: Promise<Endpoint[]> } | undefined;
  #generation = 0;

  constructor(state: AppState) {
    this.#state = state;
  }

  get(signal: AbortSignal): Promise<Endpoint[]> {
    const kept = this.#kept;
    if (kept === undefined) {
      return this.#fetch(signal);
    }
    if (performance.now() - kept.at >= ENDPOINTS_MS) {
      void this.#fetch(signal);
    }
    return Promise.resolve(kept.list);
  }

  invalidate(): void {
    this.#generation += 1;
    this.#kept = undefined;
  }

  #fetch(signal: AbortSignal): Promise<Endpoint[]> {
    const generation = this.#generation;
    const pending = this.#pending;
    if (pending !== undefined && pending.generation === generation && !pending.signal.aborted) {
      return pending.promise;
    }
    const promise = findEndpoints(this.#state, signal).then((list) => {
      if (this.#pending?.promise === promise) {
        this.#pending = undefined;
      }
      if (list !== undefined && generation === this.#generation && !signal.aborted) {
        this.#kept = { list, at: performance.now() };
      }
      return list ?? [];
    });
    this.#pending = { generation, signal, promise };
    return promise;
  }
}

/** Reads the pod once: health and endpoints together, then every probe at the same time. */
async function readPod(state: AppState, endpoints: Endpoints, signal: AbortSignal): Promise<Reading> {
  const http = state.http();
  const answers = (addr: SocketAddr | null, path: string): Promise<boolean> =>
    addr === null ? Promise.resolve(false) : live.answers(http, addr, path, signal);
  const fetched = (addr: SocketAddr | null, path: string): Promise<live.Json | undefined> =>
    addr === null ? Promise.resolve(undefined) : live.fetch(http, addr, path, signal);
  const probes = endpoints.get(signal).then(
    (found): Promise<[boolean, boolean, live.Json | undefined, live.Json | undefined]> => {
      const jicofo = endpoint(found, JICOFO);
      return Promise.all([
        answers(endpoint(found, WEB), "/"),
        answers(endpoint(found, COLIBRI), "/about/health"),
        fetched(jicofo, "/stats"),
        fetched(jicofo, "/debug?full=true"),
      ]);
    },
  );
  const [found, [web, bridge, stats, debug]] = await Promise.all([health(state, signal), probes]);
  return { health: found, web, bridge, stats, rooms: debug === undefined ? null : live.conferences(debug) };
}

/** A server's reading of the pod. */
class Watcher {
  readonly endpoints: Endpoints;
  readonly refresher: Refresher<Reading>;
  /** The pool whose close stops the reads. */
  hooked: Db | undefined;

  constructor(state: AppState) {
    this.endpoints = new Endpoints(state);
    this.refresher = new Refresher((signal) => readPod(state, this.endpoints, signal), {
      everyMs: EVERY_MS,
      idleMs: IDLE_MS,
      active: () => state.module(ID)?.isEnabled() !== false && !state.draining().aborted,
    });
  }
}

const WATCHER = Symbol("omz_meet::reading");

function watcherOf(state: AppState): Watcher {
  return state.extension(WATCHER, () => new Watcher(state));
}

/** The pod as status and room reads show it: at most {@link EVERY_MS} old while people look, else read now. */
export function current(state: AppState): Promise<Reading> {
  const watcher = watcherOf(state);
  const db = state.dbIfAttached();
  if (db !== undefined && watcher.hooked !== db) {
    // Whoever closes the pool (the server's stop, a test) stops the reads first.
    db.beforeClose(() => Promise.resolve(watcher.refresher.stop()));
    watcher.hooked = db;
  }
  return watcher.refresher.get();
}

/** Meetings were turned on, off or reconfigured: the next read asks the cluster again, endpoints included. */
export function invalidate(state: AppState): void {
  const watcher = watcherOf(state);
  watcher.endpoints.invalidate();
  watcher.refresher.invalidate();
}
