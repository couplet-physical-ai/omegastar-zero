/**
 * In-memory stand-ins for everything the CRM's install, remove and purge touch, for tests without a database.
 * They stand for the settings, the module's secrets and the audit log.
 * The real code still seals the secrets with the server key.
 * They stand for the engine's database, the K3s runtime and the lock on the database too.
 * Any other SQL fails the test.
 *
 * The lock stands for PostgreSQL's advisory lock: one holder at a time, never waiting.
 * Two OMZ processes are two instances of `install.ts`.
 * Import it with a query for the second, such as `./install.ts?other`.
 * Each keeps its own changes, and both meet at these stand-ins, as two processes meet at one database.
 */

import { spyOn } from "bun:test";

import { type AppState, audit, settings } from "../../core/index.ts";
import { type Policy, Runtime, type ServiceSpec } from "../../lib/runtime/index.ts";
import { engines, ensureSecret } from "../services/index.ts";
import * as lock from "./lock.ts";

/** A promise the test settles: something the runtime waits for, such as a pod that is slow to start. */
export interface Gate {
  promise: Promise<void>;
  open(): void;
}

export function gate(): Gate {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, open: () => resolve() };
}

/** Waits for `pending`, or rejects as an aborted runtime command does. */
function waitFor(pending: Gate, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return pending.promise;
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
    void pending.promise.then(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
  });
}

export class StandIn {
  /** `omz.settings`, by key. */
  readonly kept = new Map<string, unknown>();
  /** `omz.services_secrets`, by `module/name`. */
  readonly sealed = new Map<string, unknown>();
  readonly audited: [string, string][] = [];
  /** Every `engines.serve`, in order. */
  readonly served: { spec: ServiceSpec; policy: Policy }[] = [];
  /** The services the runtime removed, stopped, and whose volumes it removed (by volume names). */
  readonly removed: string[] = [];
  readonly stopped: string[] = [];
  readonly removedVolumes: string[][] = [];
  /** The engine databases dropped, by module id. */
  readonly dropped: string[] = [];
  /** How many times the runtime was asked to remove a service, counted before it waits for `removeGate`. */
  removeAsked = 0;
  /** How many times the lock was taken. */
  locks = 0;
  /** Reads of each setting, by key, and of each secret, by `module/name`. */
  readonly settingReads = new Map<string, number>();
  readonly secretReads = new Map<string, number>();
  /** The holder of the lock on the database, or `null`. */
  holder: symbol | null = null;
  /** While set, `serve` and the runtime's `remove` wait for it (or for their signal). */
  serveGate: Gate | null = null;
  removeGate: Gate | null = null;
  /** While set, `serve` and the runtime's `remove` fail with it. */
  serveError: Error | null = null;
  removeError: Error | null = null;
  /** While set, dropping the engine's database fails with it. */
  dropError: Error | null = null;
  readonly #spies: { mockRestore(): void }[] = [];

  /** `addr` answers where the stand-in Twenty listens. */
  constructor(
    readonly state: AppState,
    readonly addr: () => string,
  ) {}

  /** The SQL the stand-in database answers: the module's secrets and the server key. */
  #pool = {
    json: (value: unknown) => value,
    unsafe: (text: string, params: readonly unknown[]): Promise<unknown[]> => {
      const slot = `${String(params[0])}/${String(params[1])}`;
      if (text.startsWith("SELECT value FROM omz.services_secrets WHERE module = $1 AND name = $2")) {
        this.secretReads.set(slot, (this.secretReads.get(slot) ?? 0) + 1);
        return Promise.resolve(this.sealed.has(slot) ? [{ value: this.sealed.get(slot) }] : []);
      }
      if (text.startsWith("INSERT INTO omz.services_secrets (module, name, value)")) {
        this.sealed.set(slot, params[2]);
        return Promise.resolve([]);
      }
      // services' purgeSecrets asks for the deleted names (RETURNING name) and counts them.
      if (text === "DELETE FROM omz.services_secrets WHERE module = $1" || text === "DELETE FROM omz.services_secrets WHERE module = $1 RETURNING name") {
        const gone: { name: string }[] = [];
        for (const key of this.sealed.keys()) {
          if (!key.startsWith(`${String(params[0])}/`)) continue;
          this.sealed.delete(key);
          gone.push({ name: key.slice(String(params[0]).length + 1) });
        }
        return Promise.resolve(text.endsWith("RETURNING name") ? gone : []);
      }
      if (text.startsWith("INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING")) {
        const key = String(params[0]);
        if (!this.kept.has(key)) this.kept.set(key, params[1]);
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(`unexpected SQL: ${text}`));
    },
  };

  /** The names of the secrets `module` keeps. */
  secrets(module = "crm"): string[] {
    return [...this.sealed.keys()].filter((key) => key.startsWith(`${module}/`)).map((key) => key.slice(module.length + 1)).toSorted();
  }

  attach(): void {
    const read = settings.get;
    const pool = this.#pool;
    this.#spies.push(
      spyOn(this.state, "db").mockReturnValue({ sql: pool, pool: () => pool } as never),
      // The real reader, on the stored JSON, so the install state still goes through its schema.
      spyOn(settings, "get").mockImplementation(((_conn: unknown, key: string, check: never) => {
        this.settingReads.set(key, (this.settingReads.get(key) ?? 0) + 1);
        return read({ unsafe: () => Promise.resolve(this.kept.has(key) ? [{ value: this.kept.get(key) }] : []) } as never, key, check);
      }) as never),
      spyOn(settings, "set").mockImplementation(((_conn: unknown, key: string, value: unknown) => {
        this.kept.set(key, JSON.parse(JSON.stringify(value)) as unknown);
        return Promise.resolve();
      }) as never),
      spyOn(audit, "record").mockImplementation(((_conn: unknown, _actor: unknown, action: string, target: string) => {
        this.audited.push([action, target]);
        return Promise.resolve(crypto.randomUUID());
      }) as never),
      // As the real one: the role's password is a secret of the module, made on the first install.
      spyOn(engines, "provisionDatabase").mockImplementation((async (state: AppState, id: string) =>
        new engines.EngineDatabase({ name: `omz_${id}`, role: `omz_svc_${id}_test`, password: await ensureSecret(state, id, engines.DATABASE_PASSWORD) })) as never),
      spyOn(engines, "dropDatabase").mockImplementation(((_state: AppState, id: string) => {
        if (this.dropError !== null) return Promise.reject(this.dropError);
        this.dropped.push(id);
        this.sealed.delete(`${id}/${engines.DATABASE_PASSWORD}`);
        return Promise.resolve();
      }) as never),
      spyOn(engines, "databaseTls").mockImplementation((() => Promise.resolve({ kind: "off" })) as never),
      spyOn(engines, "serverConnection").mockImplementation(() => new URL("postgres://omz@127.0.0.1:5432/omz?sslmode=disable")),
      spyOn(engines, "serve").mockImplementation((async (_runtime: unknown, spec: ServiceSpec, policy: Policy, options?: { signal?: AbortSignal }) => {
        this.served.push({ spec, policy });
        if (this.serveGate !== null) await waitFor(this.serveGate, options?.signal);
        if (this.serveError !== null) throw this.serveError;
        return this.addr();
      }) as never),
      spyOn(Runtime, "fromConfig").mockReturnValue({
        remove: async (spec: ServiceSpec, options?: { signal?: AbortSignal }) => {
          this.removeAsked += 1;
          if (this.removeGate !== null) await waitFor(this.removeGate, options?.signal);
          if (this.removeError !== null) throw this.removeError;
          this.removed.push(spec.name);
        },
        removeVolumes: (spec: ServiceSpec) => {
          this.removedVolumes.push(spec.volumes.map((volume) => volume.name));
          return Promise.resolve();
        },
        stop: (spec: ServiceSpec) => {
          this.stopped.push(spec.name);
          return Promise.resolve();
        },
      } as never),
      spyOn(lock, "tryLock").mockImplementation(async () => {
        await Promise.resolve();
        if (this.holder !== null) return null;
        const me = Symbol("holder");
        this.holder = me;
        this.locks += 1;
        return {
          release: () => {
            if (this.holder === me) this.holder = null;
            return Promise.resolve();
          },
        };
      }),
    );
  }

  detach(): void {
    for (const spy of this.#spies.splice(0)) spy.mockRestore();
  }
}
