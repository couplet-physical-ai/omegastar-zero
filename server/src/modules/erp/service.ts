// The ERP as one service of the server's runtime: MariaDB, two Redis and the five `ERPNext` processes in one pod,
// talking over the pod's loopback.
// K3s runs it as a Deployment with one replica, strategy `Recreate` and volume claims.
// One-off steps run in the backend container, detached, and are followed until they end:
// creating the site, configuring it, backing it up and restoring it.

import { OmzError, Secret, compareUtf8, logger } from "../../core/index.ts";
import type { Config } from "../../core/index.ts";
import { Container, Health, Policy, Probe, Runtime, RuntimeError, images, lossy } from "../../lib/runtime/index.ts";
import type { Mount, Output, ServiceSpec, Target } from "../../lib/runtime/index.ts";
import { requestSignal, sleep } from "./cancel.ts";
import type { Secrets } from "./store.ts";

export const SERVICE = "omz-erp";
export const SITE = "erp.local";
export const HTTP_PORT = 8580;
const BACKEND_PORT = 8581;
const DB_PORT = 8583;
const CACHE_PORT = 8584;
const QUEUE_PORT = 8585;
/** The container one-off steps run in. */
export const BACKEND = "erp-backend";
/** The ERP's processes, by the name the logs operation takes. */
export const PROCESSES = [
  "backend",
  "websocket",
  "worker",
  "scheduler",
  "frontend",
  "db",
  "cache",
  "queue",
] as const;
const BENCH = "/home/frappe/frappe-bench";

/** Where the site's backups go, inside the sites volume. */
export function backupsDir(): string {
  return `${BENCH}/sites/${SITE}/private/backups`;
}

/** Where step input and output files go, inside the sites volume. */
export const JOB_DIR = "/home/frappe/frappe-bench/sites/.omz/jobs";
const POLL_MS = 3_000;
/** How long the backend container may take to accept commands after a start. */
const READY_LIMIT_MS = 600_000;

/** What a step left behind. */
export interface JobOutput {
  success: boolean;
  /** The end of its output. */
  log: string;
}

const log = logger("omz_erp::service");

/** The runtime of the server config and the ERP service in it. */
export class Place {
  readonly runtime: Runtime;

  constructor(config: Config) {
    this.runtime = Runtime.fromConfig(config);
  }

  /** Starts the service, or keeps it when it already runs with the same spec. */
  async up(secrets: Secrets): Promise<void> {
    try {
      await this.runtime.ensure(spec(secrets), Policy.IfChanged, { signal: requestSignal() });
    } catch (error) {
      throw runtimeError(error);
    }
  }

  /** Stops every process and keeps the data. */
  async down(secrets: Secrets): Promise<void> {
    try {
      await this.runtime.stop(spec(secrets), { signal: requestSignal() });
    } catch (error) {
      throw runtimeError(error);
    }
  }

  /** Removes the processes; the volumes and their data stay. */
  async remove(secrets: Secrets): Promise<void> {
    try {
      await this.runtime.remove(spec(secrets), { signal: requestSignal() });
    } catch (error) {
      throw runtimeError(error);
    }
  }

  async health(secrets: Secrets): Promise<Health> {
    try {
      return await this.runtime.health(spec(secrets), { signal: requestSignal() });
    } catch {
      return Health.Missing;
    }
  }

  /** Runs `argv` in the backend container. */
  async exec(argv: readonly string[], input: Uint8Array | null): Promise<string> {
    let out: Output;
    try {
      out = await this.runtime.exec(target(BACKEND), argv, input ?? undefined, { signal: requestSignal() });
    } catch (error) {
      throw runtimeError(error);
    }
    return checked(out, argv[0] ?? "command");
  }

  /** Runs `argv` in the backend container and answers what it wrote, byte for byte. */
  async execBytes(argv: readonly string[]): Promise<Uint8Array> {
    let out: Output;
    try {
      out = await this.runtime.exec(target(BACKEND), argv, undefined, { signal: requestSignal() });
    } catch (error) {
      throw runtimeError(error);
    }
    if (out.success()) {
      return out.stdout;
    }
    throw refused(out, argv[0] ?? "command");
  }

  /**
   * The last `lines` lines of `process`, one of {@link PROCESSES}.
   * `signal` stops the read when its request disconnects, matching Rust future cancellation.
   */
  async logs(process: string, lines: number, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    const container = `erp-${process}`;
    return this.runtime.logs(target(container), lines, { signal: options.signal ?? requestSignal() });
  }

  /** Makes every image of the service available ahead, so a new image is pulled while the old pod still runs. */
  async pull(secrets: Secrets): Promise<void> {
    const found = spec(secrets);
    const wanted = [...new Set<string>(found.containers.map((container: Container) => container.image))].toSorted(compareUtf8);
    for (const image of wanted) {
      try {
        await this.runtime.ensureImage(image, { signal: requestSignal() });
      } catch (error) {
        throw runtimeError(error);
      }
    }
  }

  /**
   * Waits until the rollout is done and the backend container of the new pod takes commands, so a step
   * never runs in a pod that is being replaced.
   */
  async waitReady(): Promise<void> {
    const deadline = Date.now() + READY_LIMIT_MS;
    for (;;) {
      let rolled = false;
      try {
        rolled = (await this.runtime.rollout(SERVICE, { signal: requestSignal() })).kind === "Done";
      } catch {
        rolled = false;
      }
      if (rolled && (await this.exec(["true"], null).then(() => true, () => false))) {
        return;
      }
      if (Date.now() >= deadline) {
        throw slow("start");
      }
      await sleep(POLL_MS);
    }
  }

  /**
   * Runs the step `omz-erp <args>` detached in the backend container,
   * and follows it until it ends or `limitMs` passes. The step id names its log and exit status files.
   * A status check that fails, such as a `kubectl exec` that hangs on a loaded machine, is tried again
   * until the limit: the step itself keeps running.
   */
  async job(id: string, args: readonly string[], limitMs: number): Promise<JobOutput> {
    const command = ["omz-erp", "job", id, ...args];
    await this.exec(command, null);
    const deadline = Date.now() + limitMs;
    for (;;) {
      await sleep(POLL_MS);
      try {
        const status = await this.exec(["omz-erp", "job-status", id], null);
        const done = jobOutput(status);
        if (done !== null) {
          return done;
        }
      } catch (error) {
        if (Date.now() < deadline) {
          log.warn("the ERP step's status did not answer; asking again", {
            job: id,
            error: error instanceof Error ? error.message : String(error),
          });
        } else {
          throw error;
        }
      }
      if (Date.now() >= deadline) {
        throw slow(args[0] ?? "step");
      }
    }
  }

  /** Writes `content` to `path` in the sites volume, readable by the ERP user only. */
  async putFile(path: string, content: Uint8Array): Promise<void> {
    await this.exec(["omz-erp", "put", path], content);
  }

  /** Reads and deletes `path` in the sites volume. */
  async takeFile(path: string): Promise<string> {
    return this.exec(["omz-erp", "take", path], null);
  }
}

function target(container: string): Target {
  return { service: SERVICE, container };
}

/** `done <code>` on the first line once the step ended, then the end of its log. */
export function jobOutput(status: string): JobOutput | null {
  const newline = status.indexOf("\n");
  const first = newline === -1 ? status : status.slice(0, newline);
  const rest = newline === -1 ? "" : status.slice(newline + 1);
  const line = first.trim();
  if (!line.startsWith("done ")) {
    return null;
  }
  const code = line.slice("done ".length);
  return { success: code.trim() === "0", log: rest };
}

export function checked(out: Output, what: string): string {
  if (out.success()) {
    return out.text();
  }
  throw refused(out, what);
}

function refused(out: Output, what: string): OmzError {
  const all = new Uint8Array(out.stdout.length + out.stderr.length);
  all.set(out.stdout, 0);
  all.set(out.stderr, out.stdout.length);
  return failed(what, tailLines(lossy(all)));
}

/** The configuration every `ERPNext` process reads. */
export function env(): Array<[string, string]> {
  return [
    ["OMZ_ERP_SITE", SITE],
    ["OMZ_ERP_DB_HOST", "127.0.0.1"],
    ["OMZ_ERP_DB_PORT", String(DB_PORT)],
    ["OMZ_ERP_REDIS_CACHE", `127.0.0.1:${CACHE_PORT}`],
    ["OMZ_ERP_REDIS_QUEUE", `127.0.0.1:${QUEUE_PORT}`],
    ["OMZ_ERP_BACKEND_PORT", String(BACKEND_PORT)],
    ["OMZ_ERP_HTTP_PORT", String(HTTP_PORT)],
    ["OMZ_ERP_WORKERS", "2"],
  ];
}

function secretEnv(secrets: Secrets): Array<[string, Secret]> {
  return [
    ["OMZ_ERP_DB_ROOT_PASSWORD", new Secret(secrets.db_root)],
    ["OMZ_ERP_REDIS_PASSWORD", new Secret(secrets.redis)],
    ["OMZ_ERP_ADMIN_PASSWORD", new Secret(secrets.admin)],
  ];
}

function mount(volume: string, path: string): Mount {
  return { volume, path };
}

/** Whether a Redis keeps its data across restarts. */
export type Keep = "Data" | "Nothing";

export function redisScript(port: number, keep: Keep): string {
  const persistence =
    keep === "Data"
      ? String.raw`dir /data\nappendonly yes\n`
      : String.raw`save \"\"\nappendonly no\nmaxmemory 256mb\nmaxmemory-policy allkeys-lru\n`;
  return (
    String.raw`printf "bind 127.0.0.1\nport ` +
    String(port) +
    String.raw`\nrequirepass %s\n` +
    persistence +
    String.raw`" "$REDIS_PASSWORD" > /tmp/redis.conf; exec redis-server /tmp/redis.conf`
  );
}

/**
 * MariaDB, on the pod's loopback. It has no readiness probe: K3s probes the pod's address, where MariaDB
 * does not listen, so a TCP probe would keep the pod from ever being ready. The backend waits for MariaDB itself,
 * and the front end's probe says when the ERP answers.
 */
function database(secrets: Secrets): Container {
  const db = new Container("erp-db", images.ERP_MARIADB);
  db.args = [
    "--port=8583",
    "--bind-address=127.0.0.1",
    "--character-set-server=utf8mb4",
    "--collation-server=utf8mb4_unicode_ci",
    "--skip-character-set-client-handshake",
    "--skip-innodb-read-only-compressed",
  ];
  db.secretEnv = [["MARIADB_ROOT_PASSWORD", new Secret(secrets.db_root)]];
  db.mounts = [mount("omz-erp-db", "/var/lib/mysql")];
  db.memoryMib = 1536;
  return db;
}

export function redis(secrets: Secrets, name: string, port: number, keep: Keep): Container {
  const container = new Container(name, images.REDIS);
  container.args = ["sh", "-euc", redisScript(port, keep)];
  container.secretEnv = [["REDIS_PASSWORD", new Secret(secrets.redis)]];
  if (keep === "Data") {
    container.mounts = [mount("omz-erp-redis", "/data")];
  }
  container.memoryMib = 512;
  return container;
}

/**
 * The ERP service. Every process listens on the pod's loopback, and only the web front faces out:
 * on the pod address, where the cluster Service reaches it.
 */
export function spec(secrets: Secrets): ServiceSpec {
  const containers: Container[] = [
    database(secrets),
    redis(secrets, "erp-cache", CACHE_PORT, "Nothing"),
    redis(secrets, "erp-queue", QUEUE_PORT, "Data"),
  ];
  const variables = env();
  variables.push(["OMZ_ERP_LISTEN", "0.0.0.0"]);
  const processes: Array<[string, string, number]> = [
    ["backend", "backend", 2048],
    ["websocket", "websocket", 512],
    ["worker", "queue", 2048],
    ["scheduler", "scheduler", 512],
    ["frontend", "frontend", 256],
  ];
  for (const [process, command, memory] of processes) {
    const container = new Container(`erp-${process}`, images.ERP);
    container.args = ["omz-erp", command];
    container.env = variables.map(([key, value]): [string, string] => [key, value]);
    container.secretEnv = secretEnv(secrets);
    container.mounts = [mount("omz-erp-sites", `${BENCH}/sites`), mount("omz-erp-logs", `${BENCH}/logs`)];
    container.memoryMib = memory;
    if (process === "frontend") {
      container.readiness = Probe.Tcp({ port: HTTP_PORT });
    }
    containers.push(container);
  }
  const volumes: Array<[string, number]> = [
    ["omz-erp-db", 20],
    ["omz-erp-redis", 1],
    ["omz-erp-sites", 20],
    ["omz-erp-logs", 1],
  ];
  return {
    name: SERVICE,
    hostname: undefined,
    containers,
    ports: [{ name: "http", port: HTTP_PORT }],
    volumes: volumes.map(([name, sizeGib]) => ({ name, sizeGib })),
    hostAliases: [],
  };
}

/** The last lines of `text`, for error messages. */
export function tailLines(text: string): string {
  // `str::lines`: split on `\n` or `\r\n`, no empty last line.
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const start = Math.max(lines.length - 5, 0);
  return lines.slice(start).join("\n");
}

export function failed(what: string, output: string): OmzError {
  return OmzError.domain(
    502,
    "erp_runtime_failed",
    output === "" ? `the ERP could not ${what}` : `the ERP could not ${what}: ${output}`,
    "Read erp.admin_logs for the process that failed, fix the cause, then retry.",
  );
}

function slow(what: string): OmzError {
  return OmzError.domain(
    504,
    "erp_job_timeout",
    `the ERP step ${what} did not finish in time`,
    "Read erp.admin_logs (process backend), then retry.",
  );
}

/** The error and its causes, as `RuntimeError::chain` writes them. */
function chainOf(error: unknown): string {
  if (error instanceof RuntimeError) {
    const failure: RuntimeError = error;
    return failure.chain();
  }
  return error instanceof Error ? error.message : String(error);
}

function runtimeError(error: unknown): OmzError {
  const chain = chainOf(error);
  // A request whose client went away stops quietly, as a dropped future did.
  if (requestSignal()?.aborted !== true) {
    log.warn("the ERP runtime failed", { error: chain });
  }
  return failed("finish a runtime step", chain);
}
