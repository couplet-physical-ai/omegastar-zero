//! Runs CPU-heavy work off the event loop, the TypeScript stand-in for tokio's `spawn_blocking`.
//!
//! Markdown/HTML <-> ProseMirror conversion, Yjs state rebuilds of bodies up to 8 MiB and imports take long enough
//! to stall live editing, SSE and WebSockets when they run on the main thread. `runBlocking` runs them on a pool of
//! Bun Workers instead. A Worker cannot receive a closure, and inside a `bun build --compile` executable it can only
//! load an entrypoint of the build, so the work is a named task: every module lists its tasks in a `blocking.ts`
//! of its own, `src/blocking-tasks.ts` registers each module's list under the module id, and the one worker file
//! (`blocking-worker.ts`, an extra entrypoint of `build/compile.ts`) imports that registry statically.
//!
//! Arguments and results are structured clones (plain data, `Uint8Array`, `Map`, ...; no functions or class
//! instances). Pass `transfer` to move buffers to the worker instead of copying them, and return
//! `withTransfer(value, buffers)` from a task to move them back. An error the task throws is thrown again in the
//! caller with the same `name` and `message` (an `OmzError` comes back as an `OmzError`), and
//! `blockingCause(error)` reads the `cause` marker (task name and the worker's stack). An unknown task name, a
//! worker that dies (`process.exit`, an uncaught error) and an aborted `signal` fail the call; a dead or aborted
//! worker is replaced by a fresh one on demand.
//!
//! The pool holds `blockingPoolSize()` workers, `max(2, availableParallelism() - 1)`, started lazily, one task per
//! worker at a time, the rest wait in FIFO order. `OMZ_BLOCKING_INLINE=1` (or `setBlockingInline(true)`) runs
//! tasks on the main thread with the same cloning and errors, for tests and hosts without workers.
//! `shutdownBlocking()` stops every worker and fails what is queued or running (tests and server drain).
//!
//! A module, for example docs, writes `src/modules/docs/blocking.ts`. It must import only what the work needs
//! (pure conversion code, never server state or the database), since every worker loads it anew:
//!
//! ```ts
//! import { withTransfer } from "../../core/blocking.ts";
//! import { markdownToDoc, docToMarkdown, rebuildState } from "../../lib/docmodel/index.ts";
//!
//! export const tasks = {
//!   toProseMirror: (args: { markdown: string }) => markdownToDoc(args.markdown),
//!   toMarkdown: (args: { doc: unknown }) => docToMarkdown(args.doc),
//!   rebuild: (args: { state: Uint8Array }) => {
//!     const state = rebuildState(args.state);
//!     return withTransfer(state, [state.buffer]);
//!   },
//! };
//! ```
//!
//! registers it with two lines in `src/blocking-tasks.ts`:
//!
//! ```ts
//! import { tasks as docsTasks } from "./modules/docs/blocking.ts";
//! // ...
//!   docs: docsTasks,
//! ```
//!
//! and calls the tasks by `<module>.<name>` from its handlers:
//!
//! ```ts
//! import { runBlocking } from "../../core/blocking.ts";
//!
//! const doc = await runBlocking<PmDoc>("docs.toProseMirror", { markdown });
//! const state = await runBlocking<Uint8Array>("docs.rebuild", { state: body }, { transfer: [body.buffer] });
//! ```

import { availableParallelism } from "node:os";
import { threadId } from "node:worker_threads";

import { type ErrorKind, OmzError } from "./error.ts";

/// A blocking task: one structured-cloneable argument in, a structured-cloneable result (or a promise of one) out.
// oxlint-disable-next-line typescript/no-explicit-any -- each task declares its own argument type
export type BlockingTask = (args: any) => unknown | Promise<unknown>;

/// Tasks by name.
export type BlockingTasks = Record<string, BlockingTask>;

export interface RunOptions {
  /// Buffers moved to the worker instead of copied; they are detached in the caller afterwards.
  transfer?: Bun.Transferable[];
  /// Aborting fails the call with `signal.reason`; a running task's worker is stopped.
  signal?: AbortSignal;
}

/// The `cause` of an error a blocking task threw (or of a worker that died running it).
export interface BlockingCause {
  blockingTask: string;
  /// The stack in the worker, when there was one.
  stack: string | undefined;
}

/// The variable that runs tasks on the main thread when set to `1`.
export const INLINE_ENV = "OMZ_BLOCKING_INLINE";

/// The pool's size: one worker per core but one (the event loop's), at least two.
export function blockingPoolSize(): number {
  return Math.max(2, availableParallelism() - 1);
}

let inlineOverride: boolean | undefined;

/// Whether tasks run on the main thread: `setBlockingInline` if set, else `OMZ_BLOCKING_INLINE=1`.
export function blockingInline(): boolean {
  return inlineOverride ?? process.env[INLINE_ENV] === "1";
}

/// Forces inline mode on or off; `undefined` goes back to `OMZ_BLOCKING_INLINE`.
export function setBlockingInline(on: boolean | undefined): void {
  inlineOverride = on;
}

/// The marker of an error `runBlocking` threw for a task, if it is one.
export function blockingCause(error: unknown): BlockingCause | undefined {
  if (!(error instanceof Error)) return undefined;
  const cause = error.cause;
  if (typeof cause !== "object" || cause === null || !("blockingTask" in cause)) return undefined;
  return cause as BlockingCause;
}

class Transferred {
  constructor(
    readonly value: unknown,
    readonly transfer: Bun.Transferable[],
  ) {}
}

/// A task's result whose `transfer` buffers move back to the caller instead of being copied.
export function withTransfer<T>(value: T, transfer: Bun.Transferable[]): T {
  return new Transferred(value, transfer) as unknown as T;
}

// ---- Wire format between the pool and its workers (internal; exported for blocking-worker.ts).

/// A task to run, as posted to a worker.
export interface Request {
  id: number;
  task: string;
  args: unknown;
}

/// An error as it crosses the thread boundary.
export interface Failure {
  name: string;
  message: string;
  stack: string | undefined;
  code: string | undefined;
  omz: OmzFields | undefined;
}

interface OmzFields {
  kind: ErrorKind;
  code: string | undefined;
  fields: Record<string, string> | undefined;
  permission: string | undefined;
  what: string | undefined;
  service: string | undefined;
  status: number | undefined;
  hint: string | undefined;
}

/// A worker's answer to a `Request`.
export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: Failure };

/// What running a task gave: the value with the buffers to transfer, or the failure.
export type Outcome = { ok: true; value: unknown; transfer: Bun.Transferable[] } | { ok: false; error: Failure };

/// The thrown value as it crosses the thread boundary.
export function toFailure(error: unknown): Failure {
  if (!(error instanceof Error)) {
    return { name: "Error", message: String(error), stack: undefined, code: undefined, omz: undefined };
  }
  const code = (error as { code?: unknown }).code;
  const omz: OmzFields | undefined =
    error instanceof OmzError
      ? {
          kind: error.kind,
          code: error.code,
          fields: error.fields,
          permission: error.permission,
          what: error.what,
          service: error.service,
          status: error.domainStatus,
          hint: error.hint,
        }
      : undefined;
  return { name: error.name, message: error.message, stack: error.stack, code: typeof code === "string" ? code : undefined, omz };
}

/// The error the caller sees for a task's failure.
export function fromFailure(task: string, failure: Failure): Error {
  const cause: BlockingCause = { blockingTask: task, stack: failure.stack };
  if (failure.omz) {
    const { kind, status, ...init } = failure.omz;
    return new OmzError(kind, failure.message, { ...dropUndefined(init), ...(status === undefined ? {} : { status }), cause });
  }
  const error = new Error(failure.message, { cause });
  error.name = failure.name;
  if (failure.code !== undefined) Object.assign(error, { code: failure.code });
  return error;
}

function dropUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/// Runs the task `task` of `tasks`; never throws.
export async function execute(tasks: BlockingTasks, task: string, args: unknown): Promise<Outcome> {
  const run = Object.hasOwn(tasks, task) ? tasks[task] : undefined;
  if (run === undefined) return { ok: false, error: toFailure(new Error(`unknown blocking task "${task}"`)) };
  try {
    const value = await run(args);
    if (value instanceof Transferred) return { ok: true, value: value.value, transfer: value.transfer };
    return { ok: true, value, transfer: [] };
  } catch (error) {
    return { ok: false, error: toFailure(error) };
  }
}

/// The failure for a result that cannot be cloned back to the caller.
export function uncloneable(task: string, error: unknown): Failure {
  const why = error instanceof Error ? error.message : String(error);
  return toFailure(new TypeError(`the result of blocking task "${task}" cannot be cloned: ${why}`));
}

/// Joins each module's tasks into one registry, named `<module>.<task>`.
export function registry(modules: Record<string, BlockingTasks>): BlockingTasks {
  const all: BlockingTasks = {};
  for (const [module, tasks] of Object.entries(modules)) {
    for (const [name, task] of Object.entries(tasks)) all[`${module}.${name}`] = task;
  }
  return all;
}

// ---- Tasks of core itself (the tests and the compiled-binary check use them).

function spin(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Busy on purpose: this is the CPU-bound work the pool exists for.
  }
}

/// Core's tasks, registered as `core.<name>`.
export const tasks = {
  /// Returns its argument and the thread that ran it.
  echo: (args: unknown) => ({ args, threadId }),
  /// Busy-loops `ms` milliseconds; with `counter` (an `Int32Array` on a `SharedArrayBuffer`) it counts the
  /// tasks running at once in `[0]` and the most seen in `[1]`.
  spin: (args: { ms: number; counter?: Int32Array }) => {
    const { counter } = args;
    if (counter) {
      const running = Atomics.add(counter, 0, 1) + 1;
      let most = Atomics.load(counter, 1);
      while (running > most) {
        const seen = Atomics.compareExchange(counter, 1, most, running);
        if (seen === most) break;
        most = seen;
      }
    }
    spin(args.ms);
    if (counter) Atomics.sub(counter, 0, 1);
    return { threadId };
  },
  /// Throws (or rejects with) an error of the given name and message, or an `OmzError` conflict with `code`.
  fail: async (args: { name?: string; message: string; code?: string; async?: boolean }) => {
    if (args.async) await Bun.sleep(1);
    if (args.code !== undefined) throw OmzError.conflict(args.code, args.message);
    const error = new Error(args.message);
    if (args.name !== undefined) error.name = args.name;
    throw error;
  },
  /// Returns `bytes` reversed, moved back.
  reverse: (args: { bytes: Uint8Array }) => {
    const reversed = args.bytes.toReversed();
    return withTransfer(reversed, [reversed.buffer]);
  },
  /// Returns a value that cannot be cloned.
  uncloneable: () => () => 1,
  /// Ends the worker (`exit`) or crashes it with an uncaught error (`throw`).
  crash: (args: { how: "exit" | "throw" }) => {
    if (args.how === "exit") process.exit(3);
    setTimeout(() => {
      throw new Error("crashed on purpose");
    });
    return new Promise(() => {});
  },
};

// ---- The pool.

interface Job {
  task: string;
  args: unknown;
  transfer: Bun.Transferable[];
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  onAbort: (() => void) | undefined;
}

interface Slot {
  worker: Worker;
  job: Job | undefined;
  id: number;
  dead: boolean;
  closed: Promise<void>;
}

const slots: Slot[] = [];
const queue: Job[] = [];
let nextId = 1;

/// The worker entrypoint. From source it sits next to this file. In a compiled executable every bundled module
/// shares the entry's `import.meta.url` (`/$bunfs/root/omzero`), and the worker is the build's entrypoint
/// `core/blocking-worker.ts` (compile.ts builds with `--root src`, Bun names it `core/blocking-worker.js` and
/// resolves the `.ts` name to it).
export function workerUrl(base: string = import.meta.url): URL {
  return base.includes("/$bunfs/") ? new URL("./core/blocking-worker.ts", base) : new URL("./blocking-worker.ts", base);
}

/// The pool right now, for tests and diagnostics.
export function blockingStats(): { workers: number; busy: number; queued: number } {
  return { workers: slots.length, busy: slots.filter((s) => s.job !== undefined).length, queued: queue.length };
}

/// Runs the blocking task `task` with `args` off the event loop and returns its result.
export function runBlocking<T>(task: string, args: unknown, options: RunOptions = {}): Promise<T> {
  const { transfer = [], signal } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (blockingInline()) return runInline<T>(task, args, transfer, signal);
  return new Promise<T>((resolve, reject) => {
    const job: Job = { task, args, transfer, signal, resolve: resolve as (value: unknown) => void, reject, onAbort: undefined };
    if (signal) {
      job.onAbort = () => abort(job);
      signal.addEventListener("abort", job.onAbort, { once: true });
    }
    queue.push(job);
    dispatch();
  });
}

async function runInline<T>(task: string, args: unknown, transfer: Bun.Transferable[], signal: AbortSignal | undefined): Promise<T> {
  const { TASKS } = await import("../blocking-tasks.ts");
  signal?.throwIfAborted();
  const outcome = await execute(TASKS, task, structuredClone(args, { transfer }));
  signal?.throwIfAborted();
  if (!outcome.ok) throw fromFailure(task, outcome.error);
  try {
    return structuredClone(outcome.value, { transfer: outcome.transfer }) as T;
  } catch (error) {
    throw fromFailure(task, uncloneable(task, error));
  }
}

function settle(job: Job, outcome: { value: unknown } | { error: unknown }): void {
  if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
  if ("error" in outcome) job.reject(outcome.error);
  else job.resolve(outcome.value);
}

function dispatch(): void {
  while (queue.length > 0) {
    let slot = slots.find((s) => s.job === undefined);
    if (!slot) {
      if (slots.length >= blockingPoolSize()) return;
      slot = spawn();
    }
    const job = queue.shift() as Job;
    start(slot, job);
  }
}

function start(slot: Slot, job: Job): void {
  const request: Request = { id: nextId++, task: job.task, args: job.args };
  try {
    slot.worker.postMessage(request, job.transfer);
  } catch (error) {
    settle(job, { error });
    return;
  }
  slot.id = request.id;
  slot.job = job;
  slot.worker.ref();
}

function spawn(): Slot {
  const worker = new Worker(workerUrl());
  let closed!: () => void;
  const slot: Slot = { worker, job: undefined, id: 0, dead: false, closed: new Promise((resolve) => (closed = resolve)) };
  worker.unref();
  worker.addEventListener("message", (event: MessageEvent<Reply>) => {
    const reply = event.data;
    const job = slot.job;
    if (slot.dead || !job || reply.id !== slot.id) return;
    slot.job = undefined;
    worker.unref();
    settle(job, reply.ok ? { value: reply.value } : { error: fromFailure(job.task, reply.error) });
    dispatch();
  });
  worker.addEventListener("error", (event) => {
    crashed(slot, event instanceof ErrorEvent ? event.message : "error");
  });
  worker.addEventListener("close", (event) => {
    closed();
    crashed(slot, `exit code ${(event as CloseEvent).code}`);
  });
  slots.push(slot);
  return slot;
}

/// Drops a worker that died on its own; its task fails and the queue moves on (a new worker starts when needed).
function crashed(slot: Slot, detail: string): void {
  if (slot.dead) return;
  const job = retire(slot);
  if (job) {
    const why = detail.trim().split("\n").findLast((line) => line.trim() !== "") ?? detail;
    const error = new Error(`blocking task "${job.task}" ended its worker (${why.trim()})`, {
      cause: { blockingTask: job.task, stack: detail } satisfies BlockingCause,
    });
    settle(job, { error });
  }
  dispatch();
}

/// Takes a worker out of the pool and stops it; returns the task it was running.
function retire(slot: Slot): Job | undefined {
  slot.dead = true;
  const index = slots.indexOf(slot);
  if (index !== -1) slots.splice(index, 1);
  slot.worker.terminate();
  const job = slot.job;
  slot.job = undefined;
  return job;
}

function abort(job: Job): void {
  const reason = job.signal?.reason;
  const queued = queue.indexOf(job);
  if (queued !== -1) {
    queue.splice(queued, 1);
    settle(job, { error: reason });
    return;
  }
  const slot = slots.find((s) => s.job === job);
  if (!slot) return;
  retire(slot);
  settle(job, { error: reason });
  dispatch();
}

function shutDown(): Error {
  return new Error("the blocking pool shut down");
}

/// Stops every worker and fails the tasks queued or running. The pool starts again on the next `runBlocking`.
export async function shutdownBlocking(): Promise<void> {
  for (const job of queue.splice(0)) settle(job, { error: shutDown() });
  const stopping = [...slots];
  for (const slot of stopping) {
    const job = retire(slot);
    if (job) settle(job, { error: shutDown() });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 5000);
    timer.unref();
  });
  await Promise.race([Promise.all(stopping.map((slot) => slot.closed)), late]);
  clearTimeout(timer);
}
