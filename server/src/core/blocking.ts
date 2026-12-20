//! Runs CPU-heavy work off the event loop, like Tokio's `spawn_blocking`.
//!
//! Markdown/HTML-to-ProseMirror conversion, Yjs rebuilds of bodies up to 8 MiB, and imports can stall the main thread.
//! Live editing, SSE, and WebSockets can stall when those operations run there.
//! `runBlocking` uses tinypool's worker-thread pool for CPU-heavy tasks.
//!
//! Workers cannot receive closures. Compiled Bun executables load worker code only from build entrypoints.
//! Named tasks solve both constraints. Each module declares tasks in its own `blocking.ts`.
//! `src/blocking-tasks.ts` registers module task maps by module id.
//! `blocking-worker.ts` statically imports the registry.
//!
//! Arguments and results use structured cloning. Supported values include plain data, `Uint8Array`, and `Map`.
//!
//! Functions and class instances cannot cross the worker boundary.
//! Pass `transfer` to send buffers into a worker without copying.
//! Return `withTransfer(value, buffers)` to transfer buffers back.
//!
//! Worker errors retain their `name` and `message`; `OmzError` instances retain their type.
//! `blockingCause(error)` returns the task name and worker stack.
//!
//! Unknown tasks, uncloneable results, worker failures, load failures, and aborted signals reject the call.
//! Tinypool replaces workers that die or abort.
//!
//! The pool starts workers on demand, up to `blockingPoolSize()` = `max(2, availableParallelism() - 1)`.
//! Each worker runs one task. Other tasks wait in FIFO order.
//! `OMZ_BLOCKING_INLINE=1` or `setBlockingInline(true)` runs tasks on the main thread.
//! Inline mode preserves cloning and error behavior for tests and hosts without workers.
//! `shutdownBlocking()` stops workers and rejects queued or running tasks. Tests and server shutdown drain the pool.
//!
//! Each module declares work in its own `blocking.ts`, such as `src/modules/docs/blocking.ts`.
//! Worker tasks should import only pure work dependencies, not server state or the database.
//! Every worker loads the task modules independently.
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
//! Register the module with an import and registry entry in `src/blocking-tasks.ts`:
//!
//! ```ts
//! import { tasks as docsTasks } from "./modules/docs/blocking.ts";
//! // ...
//!   docs: docsTasks,
//! ```
//!
//! Handlers call tasks by `<module>.<name>` with `runBlocking`:
//!
//! ```ts
//! import { runBlocking } from "../../core/blocking.ts";
//!
//! const doc = await runBlocking<PmDoc>("docs.toProseMirror", { markdown });
//! const state = await runBlocking<Uint8Array>("docs.rebuild", { state: body }, { transfer: [body.buffer] });
//! ```

import { availableParallelism, cpus } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { threadId } from "node:worker_threads";

import Tinypool, { kTransferable, kValue } from "tinypool";

import { type ErrorKind, OmzError } from "./error.ts";

/// A blocking task: one structured-cloneable argument in, a structured-cloneable result (or a promise of one) out.
// oxlint-disable-next-line typescript/no-explicit-any -- each task declares its own argument type
export type BlockingTask = (args: any) => unknown | Promise<unknown>;

/// Tasks by name.
export type BlockingTasks = Record<string, BlockingTask>;

export interface RunOptions {
  /// Buffers transferred to the worker instead of copied; the caller's buffers become detached.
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
/// Bun answers `availableParallelism()` from `navigator.hardwareConcurrency`.
/// A library that replaces `globalThis.navigator` (pdfjs-dist's legacy build does) makes it `undefined`.
/// The core count then comes from `cpus()`.
export function blockingPoolSize(): number {
  const parallel = availableParallelism();
  const cores = Number.isInteger(parallel) && parallel > 0 ? parallel : cpus().length;
  return Math.max(2, cores - 1);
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

/// A task to run, as handed to a worker.
export interface Request {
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
export type Reply = { ok: true; value: unknown } | { ok: false; error: Failure };

/// What running a task gave: the value with the buffers to transfer, or the failure.
export type Outcome = { ok: true; value: unknown; transfer: Bun.Transferable[] } | { ok: false; error: Failure };

/// `value` as tinypool posts it with the `transfer` buffers moved instead of copied.
export function moving(value: object, transfer: Bun.Transferable[]): unknown {
  return transfer.length === 0 ? value : Tinypool.move({ [kTransferable]: transfer, [kValue]: value });
}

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

/// Joins each module's tasks into one registry, named `<module>.<task>`.
export function registry(modules: Record<string, BlockingTasks>): BlockingTasks {
  const all: BlockingTasks = {};
  for (const [module, tasks] of Object.entries(modules)) {
    for (const [name, task] of Object.entries(tasks)) all[`${module}.${name}`] = task;
  }
  return all;
}

function spin(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // CPU-bound work gives the pool a measurable workload.
  }
}

/// Core's tasks, registered as `core.<name>`.
export const tasks = {
  /// Returns its argument and the thread that ran it.
  echo: (args: unknown) => ({ args, threadId }),
  /// Busy-loops for `ms` milliseconds. `counter` is a shared `Int32Array`.
  /// Slot 0 records concurrent tasks; slot 1 stores the highest count.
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

/// Idle workers stay up: the longest delay a timer takes (a longer one would fire at once).
const KEEP_IDLE_MS = 2 ** 31 - 1;

/// How long `shutdownBlocking` waits for the workers to stop.
const SHUTDOWN_WAIT_MS = 5000;

let pool: Tinypool | undefined;
/// Calls handed to the pool and not settled yet.
let pending = 0;
/// The error of a pool whose workers fail to load, for the calls it had queued.
const loadErrors = new WeakMap<Tinypool, unknown>();
const watched = new WeakSet<object>();

/// Tinypool loads tasks from `blocking-worker.ts` in source builds. Its worker entry lives in `node_modules`.
/// Compiled modules share `import.meta.url` at `/$bunfs/root/omzero`.
/// Tinypool then loads `/$bunfs/root/entry/worker.js`, built from `src/entry/worker.ts`.
/// The build entry exports tinypool's worker and re-exports `blocking-worker.ts`.
/// The worker loads tasks from the re-exported task module.
export function workerUrl(base: string = import.meta.url): URL {
  return base.includes("/$bunfs/") ? new URL("./entry/worker.js", base) : new URL("./blocking-worker.ts", base);
}

/// The pool right now, for tests and diagnostics. `busy` counts the calls a worker has taken or is starting for.
export function blockingStats(): { workers: number; busy: number; queued: number } {
  const queued = pool?.queueSize ?? 0;
  return { workers: pool?.threads.length ?? 0, busy: Math.max(0, pending - queued), queued };
}

function currentPool(): Tinypool {
  if (pool) return pool;
  const created = new Tinypool({
    filename: workerUrl().href,
    // tinypool refills a crashed worker only up to `minThreads`; with one, calls queued behind crashes still run.
    minThreads: 1,
    maxThreads: blockingPoolSize(),
    idleTimeout: KEEP_IDLE_MS,
  });
  created.on("error", (error: unknown) => failedIdle(created, error));
  pool = created;
  return created;
}

/// A worker failed while it ran no task, which means its file did not load. Once no worker is left the queued
/// calls would wait forever, so they fail with that error and the next call starts a new pool.
function failedIdle(failed: Tinypool, error: unknown): void {
  if (failed.threads.length > 0) return;
  loadErrors.set(failed, error);
  failed.cancelPendingTasks();
  if (pool === failed) {
    pool = undefined;
    void failed.destroy().catch(() => undefined);
  }
}

/// Tinypool's thread runtime reports task failures on an `error` event.
/// A worker exiting through `process.exit` would otherwise leave its task pending.
/// The process runtime reports exits as errors, and this listener does the same.
function watch(current: Tinypool): void {
  for (const worker of current.threads) {
    if (watched.has(worker)) continue;
    watched.add(worker);
    // tinypool's own listener runs first and may start a replacement.
    worker.on("error", () => watch(current));
    worker.once("exit", (code: number) => {
      if (current.threads.includes(worker)) worker.emit("error", new Error(`Worker exited unexpectedly (exit code ${code})`));
      watch(current);
    });
  }
}

/// Marks pool failures, including dead or unloaded workers and uncloneable values.
/// The marker replaces the cause supplied by the runtime.
function marked(task: string, error: unknown): unknown {
  if (error instanceof Error) error.cause = { blockingTask: task, stack: error.stack } satisfies BlockingCause;
  return error;
}

/// Runs the blocking task `task` with `args` off the event loop and returns its result.
export function runBlocking<T>(task: string, args: unknown, options: RunOptions = {}): Promise<T> {
  const { transfer = [], signal } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (blockingInline()) return runInline<T>(task, args, transfer, signal);
  return runPooled<T>(task, args, transfer, signal);
}

async function runPooled<T>(task: string, args: unknown, transfer: Bun.Transferable[], signal: AbortSignal | undefined): Promise<T> {
  const current = currentPool();
  const request: Request = { task, args };
  const running = current.run(moving(request, transfer), { signal: signal ?? null });
  watch(current);
  pending += 1;
  let reply: Reply;
  try {
    reply = (await running) as Reply;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const cancelled = (error as Error | undefined)?.name === "CancelError";
    throw marked(task, (cancelled ? loadErrors.get(current) : undefined) ?? error);
  } finally {
    pending -= 1;
  }
  if (!reply.ok) throw fromFailure(task, reply.error);
  return reply.value as T;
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
    throw marked(task, error);
  }
}

/// Stops every worker and fails the tasks queued or running. The pool starts again on the next `runBlocking`.
export async function shutdownBlocking(): Promise<void> {
  const current = pool;
  pool = undefined;
  if (!current) return;
  // A worker that fails while it stops is stopped all the same.
  const stopped = current.destroy().catch(() => undefined);
  await Promise.race([stopped, sleep(SHUTDOWN_WAIT_MS, undefined, { ref: false })]);
}
