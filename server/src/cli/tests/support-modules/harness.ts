// Shared helpers for CLI tests that run real modules in process.
// The tests cover meet, tasks_live, and upload.
// They start the `omzero` child, query the server pool, and serve the router.
// Each test imports its modules, the server's `Db` driver, and core's `TempDb`.
// `TempDb` creates a fresh database for each test.

import { resolve } from "node:path";

import type { Sql } from "../../../core/index.ts";

/// The entry point the release binary is built from; for everything but `serve` it runs the CLI.
export const MAIN = resolve(import.meta.dir, "../../../main.ts");

/// No `omzero` run may hang a test.
const CHILD_TIMEOUT_MS = 120_000;

/// `Uuid::from_u128(n)` in its hyphenated form.
export function uuidFromU128(n: bigint): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/// `Uuid::now_v7().simple()`: 32 lower-case hex digits.
export function nowV7Simple(): string {
  return Bun.randomUUIDv7().replaceAll("-", "");
}

/// `Uuid::now_v7()`.
export function nowV7(): string {
  return Bun.randomUUIDv7();
}

/// The server's pool, `Db.pool()` (postgres.js), as `PgPool` in the Rust tests.
export type Pool = Sql;

/// `sqlx::query(text).bind(..).execute(&pool)`.
export async function execute(pool: Pool, text: string, params: unknown[] = []): Promise<void> {
  await pool.unsafe(text, params as never[]);
}

/// Every row of `text` with `params`, each as its column values in order.
export async function rows(pool: Pool, text: string, params: unknown[] = []): Promise<unknown[][]> {
  return (await pool.unsafe(text, params as never[]).values()) as unknown[][];
}

/// The first column of every row, as `sqlx::query_scalar(..).fetch_all`.
export async function scalars(pool: Pool, text: string, params: unknown[] = []): Promise<unknown[]> {
  return (await rows(pool, text, params)).map((row) => row[0]);
}

/// The first column of the one row, as `sqlx::query_scalar(..).fetch_one`.
export async function scalar(pool: Pool, text: string, params: unknown[] = []): Promise<unknown> {
  const all = await rows(pool, text, params);
  const row = all[0];
  if (row === undefined) throw new Error("no rows returned by a query that expected to return at least one row");
  return row[0];
}

/// Text of a byte buffer, invalid sequences replaced, as `String::from_utf8_lossy`.
export function lossy(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/// What a finished `omzero` run left: `std::process::Output`.
export interface Output {
  status: number | null;
  success: boolean;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

/// `std::process::Command` for the `omzero` binary: Bun running the entry point, the parent's environment
/// with the overrides on top.
export class Command {
  private readonly argv: string[] = [];
  private readonly vars: Record<string, string | undefined> = { ...process.env };

  arg(value: string): this {
    this.argv.push(value);
    return this;
  }

  args(values: readonly string[]): this {
    this.argv.push(...values);
    return this;
  }

  env(key: string, value: string): this {
    this.vars[key] = value;
    return this;
  }

  envRemove(key: string): this {
    delete this.vars[key];
    return this;
  }

  /// Runs it to the end with `input` on stdin (closed after it), or no stdin at all, as `Command::output`.
  async output(input?: string): Promise<Output> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.vars)) {
      if (value !== undefined) env[key] = value;
    }
    const child = Bun.spawn([process.execPath, MAIN, ...this.argv], {
      env,
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (input !== undefined && child.stdin !== undefined && typeof child.stdin !== "number") {
      child.stdin.write(input);
      await child.stdin.end();
    }
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).bytes(),
      child.exited,
    ]);
    return { status, success: status === 0, stdout, stderr };
  }
}

/// A request handler: the router's `fetch`.
export type Handler = (request: Request, server: Bun.Server<undefined>) => Response | Promise<Response>;

/// `TcpListener::bind` then `axum::serve(listener, app)`: the port is known before the app is.
/// Until [`Listener.serve`] it answers 503.
export class Listener {
  private handler: Handler | undefined;
  private readonly server: Bun.Server<undefined>;

  constructor(hostname: string, port: number) {
    this.server = Bun.serve({
      hostname,
      port,
      idleTimeout: 0,
      fetch: (request, server) =>
        this.handler === undefined ? new Response(null, { status: 503 }) : this.handler(request, server),
    });
  }

  static bind(hostname: string, port: number): Listener {
    return new Listener(hostname, port);
  }

  /// The port it listens on, `local_addr().port()`.
  port(): number {
    return this.server.port ?? 0;
  }

  /// `local_addr()`, as `host:port`.
  localAddr(): string {
    return `${this.server.hostname}:${this.port()}`;
  }

  serve(handler: Handler): void {
    this.handler = handler;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}

/// The router's handler for a Bun server: Hono's `fetch(request, env)`, with the Bun server as `env`.
export function handlerOf(app: { fetch(request: Request, ...rest: never[]): Response | Promise<Response> }): Handler {
  const fetch = app.fetch as (request: Request, server: Bun.Server<undefined>) => Response | Promise<Response>;
  return (request, server) => fetch.call(app, request, server);
}

/// Rust `{:?}` of a list of strings, for failure messages.
export function debugArgs(args: readonly string[]): string {
  return `[${args.map((arg) => JSON.stringify(arg)).join(", ")}]`;
}

/// A parsed JSON value, `serde_json::Value`: the tests index into it freely, as the Rust tests do.
// oxlint-disable-next-line no-explicit-any
export type Value = any;
