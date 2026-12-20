/**
 * The docs hub stores principal and directory caches shared by routes and background tasks.
 * Every lookup finds the same hub in its typed state slot. [`start`] runs before serving; [`Docs.stop`] runs after.
 */
import { type AppState, logger } from "../../core/index.ts";

import { PrincipalCache } from "./caller.ts";
import { counters } from "./health.ts";
import { start as liveStart } from "./live.ts";
import { run as orphanRun } from "./m3/attachments/orphan.ts";
import { register as registerMentionPages } from "./m3/mentions/pages.ts";
import { run as embedRun } from "./m3/search/embed.ts";
import { DirectoryCache } from "./principals.ts";
import { timeout, type WatchReceiver, type WatchSender, watchSender } from "./sync.ts";
import { spawn as upgradeSpawn } from "./upgrade.ts";

const log = logger("omz_docs::hub");

/** How long [`Docs.stop`] waits for background tasks before abandoning them. */
export const STOP_WITHIN = 10_000; // ms

/**
 * How long [`Docs.stop`] waits for background tasks to end after aborting them. `JoinSet::shutdown` waits for tasks.
 * A JavaScript task ends when the IO passed [`Stopping.signal`] to gives up. A task that ignores the signal cannot
 * be forced, so it is abandoned after this grace period.
 */
export const ABORT_GRACE = 1_000; // ms

/** A spawned background task: its promise never rejects; a failure is kept for the stop log. */
interface Task {
  done: Promise<void>;
  settled: boolean;
  error: { value: unknown } | null;
}

/** One server's shared docs state. */
export class Hub {
  readonly principals = new PrincipalCache();
  readonly directory = new DirectoryCache();
  readonly #stopping: WatchSender<boolean> = watchSender(false);
  // One receiver and one wait shared by every [`Stopping`], so a stream that waits each turn adds nothing.
  readonly #receiver: WatchReceiver<boolean>;
  readonly #stopped: Promise<boolean | null>;
  readonly #abort = new AbortController();
  #tasks = new Set<Task>();

  constructor() {
    this.#receiver = this.#stopping.subscribe();
    this.#stopped = this.#receiver.waitFor((stopping) => stopping);
  }

  /** Runs `task` until the server stops. It gets a [`Stopping`] to watch; [`Docs.stop`] waits for it. */
  spawn(task: (stopping: Stopping) => Promise<void>): void {
    const stopping = this.stopping();
    const entry: Task = { done: Promise.resolve(), settled: false, error: null };
    entry.done = (async () => {
      try {
        await task(stopping);
      } catch (error) {
        // An aborted tokio task ends `Cancelled`, which `shutdown` drops unlogged: a task that rejects once
        // [`Stopping.signal`] fired (its IO gave up) is that.
        if (!this.#abort.signal.aborted) {
          // tokio prints a panicking task's message when it happens; the stop log names it again.
          log.error("docs: a background task failed", { error });
          entry.error = { value: error };
        }
      } finally {
        entry.settled = true;
        if (entry.error === null) this.#tasks.delete(entry);
      }
    })();
    this.#tasks.add(entry);
  }

  /** A [`Stopping`] for work that is not a spawned task, such as a stream. */
  stopping(): Stopping {
    return new Stopping(this.#receiver, this.#stopped, this.#abort.signal);
  }

  /** The tasks not joined yet (the `JoinSet`). */
  tasks(): Set<Task> {
    return this.#tasks;
  }

  /** Marks the hub stopping: every [`Stopping.wait`] resolves. */
  signalStop(): void {
    this.#stopping.sendReplace(true);
  }

  /** Takes every spawned task out of the hub, leaving it empty (`mem::take` of the `JoinSet`). */
  takeTasks(): Set<Task> {
    const tasks = this.#tasks;
    this.#tasks = new Set();
    return tasks;
  }

  /** Aborts what is still running at the bound: [`Stopping.signal`] fires, cancelling the IO tasks passed it on. */
  abortTasks(): void {
    this.#abort.abort();
  }
}

/** Tells a background task that the server is stopping. */
export class Stopping {
  readonly #receiver: WatchReceiver<boolean>;
  readonly #stopped: Promise<boolean | null>;
  readonly #aborted: AbortSignal;

  constructor(receiver: WatchReceiver<boolean>, stopped: Promise<boolean | null>, aborted: AbortSignal) {
    this.#receiver = receiver;
    this.#stopped = stopped;
    this.#aborted = aborted;
  }

  /** Resolves once the server stops. */
  async wait(): Promise<void> {
    const stopped = await this.#stopped;
    if (stopped === null) log.debug("docs: hub dropped before stop");
  }

  /** The server is stopping now. */
  get stopped(): boolean {
    return this.#receiver.borrow();
  }

  /**
   * Aborted when [`Docs.stop`] gives up on the tasks still running at its bound (tokio aborts them there):
   * pass it to fetches, queries and sleeps so they end.
   */
  get signal(): AbortSignal {
    return this.#aborted;
  }

  clone(): Stopping {
    return new Stopping(this.#receiver, this.#stopped, this.#aborted);
  }
}

// The hub's slot in the state.
const HUB_KEY = Symbol("docs.hub");

/** The hub of `state`, made on first use. */
export function hub(state: AppState): Hub {
  return state.extension(HUB_KEY, () => new Hub());
}

/** The running docs background work, returned by [`start`]. Call `stop()` after the server returns. */
export class Docs {
  readonly #hub: Hub;

  constructor(h: Hub) {
    this.#hub = h;
  }

  /**
   * Tells every background task to stop and waits up to [`STOP_WITHIN`] for them.
   * Tasks still running then are aborted (see [`ABORT_GRACE`]).
   */
  async stop(): Promise<void> {
    await this.stopWithin(STOP_WITHIN);
  }

  /** [`Docs.stop`] with its own bound, in ms. */
  async stopWithin(bound: number): Promise<void> {
    this.#hub.signalStop();
    const tasks = this.#hub.takeTasks();
    const joined = new Set<Task>();
    const drained = await timeout(
      bound,
      (async () => {
        // `join_next`: in the order they finish.
        let left = [...tasks];
        while (left.length > 0) {
          const done = await Promise.race(left.map((task) => task.done.then(() => task)));
          joined.add(done);
          left = left.filter((task) => task !== done);
          if (done.error !== null) {
            log.warn("docs: a background task failed while stopping", { error: done.error.value });
          }
        }
      })(),
    );
    if (!drained.ok) {
      const left = [...tasks].filter((task) => !joined.has(task));
      log.warn("docs: background tasks did not stop in time; aborting them", { left: left.length });
      // `tasks.shutdown().await`: abort every task, then wait for them to end.
      this.#hub.abortTasks();
      await timeout(ABORT_GRACE, Promise.all(left.map((task) => task.done)));
    }
  }
}

/** Starts the docs background work of `state`; call before serving. */
export function start(state: AppState): Docs {
  registerMentionPages(state);
  upgradeSpawn(state);
  counters(state);
  liveStart(state);
  orphanRun(state);
  embedRun(state);
  return new Docs(hub(state));
}
