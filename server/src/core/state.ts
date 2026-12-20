import type { Membership, MembershipLookup } from "./actor.ts";
import { realign } from "./audit.ts";
import type { Authenticator } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { OmzError } from "./error.ts";
import { HttpClient } from "./http.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { runMigrations, type Migrator } from "./migrate.ts";
import { Module, type ModuleSpec, syncStates } from "./module.ts";
import { get, SETUP_COMPLETE } from "./settings.ts";

/// `setup` until the first admin exists, `ready` after.
export type Mode = "setup" | "ready";

/// The reason [`AppState.draining`] aborts with: a timeout, so a long poll ends as when its wait runs out.
export const DRAIN_REASON = new DOMException("the server is stopping", "TimeoutError");

/// Shared state of the running server, handed to every module's `routes(state)`.
export class AppState {
  readonly #config: Config;
  #db: Db | undefined;
  readonly #http: HttpClient;
  readonly #modules: Module[];
  /// Built-in modules a service module installed on v0.2.5 holds the id of; see [`setDormant`].
  readonly #dormant = new Set<string>();
  readonly #wakers = new Map<string, (() => void)[]>();
  readonly #authenticator: Authenticator;
  #membership: MembershipLookup | undefined;
  #ready = false;
  readonly #extensions = new Map<unknown, unknown>();
  readonly #drain = new AbortController();

  /// Starts in setup mode with no database and every module in its default state.
  constructor(config: Config, specs: ModuleSpec[], authenticator: Authenticator) {
    this.#config = config;
    this.#http = new HttpClient();
    this.#modules = specs.map((spec) => new Module(spec));
    this.#authenticator = authenticator;
  }

  /// The same as `new AppState(config, specs, authenticator)`.
  static new(config: Config, specs: ModuleSpec[], authenticator: Authenticator): AppState {
    return new AppState(config, specs, authenticator);
  }

  /// Aborts once the server's drain starts. Long polls end on it, so a stop does not wait for them.
  draining(): AbortSignal {
    return this.#drain.signal;
  }

  /// Starts the drain for the modules: [`draining`] aborts.
  startDrain(): void {
    this.#drain.abort(DRAIN_REASON);
  }

  config(): Config {
    return this.#config;
  }

  /// The database; throws `OmzError.notReady()` until setup has connected one.
  db(): Db {
    if (this.#db === undefined) throw OmzError.notReady();
    return this.#db;
  }

  /// The database or `undefined`, without throwing.
  dbIfAttached(): Db | undefined {
    return this.#db;
  }

  /// Connects the server to its database: runs the migrations of core and of every module,
  /// loads the stored module states, and enters ready mode when setup has completed before.
  /// A second call is a `database_already_set` conflict.
  async attachDb(db: Db): Promise<void> {
    const migrators: Migrator[] = [MIGRATOR];
    const owners = new Map<Migrator, string>([[MIGRATOR, "core"]]);
    for (const module of this.#modules) {
      if (module.spec.migrations !== null) {
        migrators.push(module.spec.migrations);
        owners.set(module.spec.migrations, module.spec.id);
      }
    }
    try {
      await runMigrations(db.sql, migrators, owners);
    } catch (error) {
      throw OmzError.from(error);
    }
    await realign(db.sql);
    const complete = await get<unknown>(db.sql, SETUP_COMPLETE);
    this.setDb(db);
    await syncStates(this);
    if (complete === true) this.setMode("ready");
  }

  private setDb(db: Db): void {
    if (this.#db !== undefined) {
      throw OmzError.conflict("database_already_set", "the database is already configured");
    }
    this.#db = db;
  }

  /// Client for calls to bundled services and the outside world.
  http(): HttpClient {
    return this.#http;
  }

  /// The modules of this server: every compiled-in module but the dormant ones.
  modules(): readonly Module[] {
    return this.#modules.filter((module) => !this.#dormant.has(module.spec.id));
  }

  /// Module `id`; `undefined` while it is dormant, as for an id no module has.
  module(id: string): Module | undefined {
    return this.#dormant.has(id) ? undefined : this.#modules.find((module) => module.spec.id === id);
  }

  /// Every compiled-in module, the dormant ones too: for mounting routes and running migrations.
  allModules(): readonly Module[] {
    return this.#modules;
  }

  /// Whether built-in module `id` is dormant.
  isDormant(id: string): boolean {
    return this.#dormant.has(id);
  }

  /// Makes the built-in modules `ids` dormant: a service module installed on v0.2.5 holds their ids and keeps them.
  /// A dormant module is left out of [`modules`] and [`module`], so it has no state, permissions, page or API
  /// description, and its start waits for [`wake`]. Its routes stay mounted and hand every request to the service
  /// module. Call it before [`attachDb`]; ids no compiled-in module has are ignored.
  setDormant(ids: Iterable<string>): void {
    for (const id of ids) {
      if (this.#modules.some((module) => module.spec.id === id)) this.#dormant.add(id);
    }
  }

  /// Runs `start` when the dormant module `id` wakes.
  onWake(id: string, start: () => void): void {
    this.#wakers.set(id, [...(this.#wakers.get(id) ?? []), start]);
  }

  /// Wakes the dormant module `id` once the service module holding its id is gone, without a restart.
  /// It joins [`modules`], gets its row and state in `omz.modules`, then its [`onWake`] starts run.
  async wake(id: string): Promise<void> {
    if (!this.#dormant.delete(id)) return;
    const starts = this.#wakers.get(id) ?? [];
    this.#wakers.delete(id);
    try {
      if (this.#db !== undefined) await syncStates(this);
    } finally {
      for (const start of starts) start();
    }
  }

  authenticator(): Authenticator {
    return this.#authenticator;
  }

  /// A handle that does not keep the state alive.
  downgrade(): WeakAppState {
    return new WeakAppState(this);
  }

  /// The state's one value for `key`, made by `init` on first use and shared from then on.
  /// Pass one module-level `Symbol` (or a unique string) per kind of value.
  /// `init` must not call `extension`.
  extension<T>(key: unknown, init: () => T): T {
    if (this.#extensions.has(key)) return this.#extensions.get(key) as T;
    const value = init();
    this.#extensions.set(key, value);
    return value;
  }

  /// How many extension values the state holds (Rust showed this in `Debug`).
  extensionCount(): number {
    return this.#extensions.size;
  }

  /// Installs how [`AppState.membership`] finds people. A second call is a `membership_already_set` conflict.
  setMembership(lookup: MembershipLookup): void {
    if (this.#membership !== undefined) {
      throw OmzError.conflict("membership_already_set", "the membership lookup is already installed");
    }
    this.#membership = lookup;
  }

  /// The email and groups of `person`; empty when no lookup is installed.
  async membership(person: string): Promise<Membership> {
    const lookup = this.#membership;
    return lookup === undefined ? { email: "", groups: [] } : lookup(this, person);
  }

  mode(): Mode {
    return this.#ready ? "ready" : "setup";
  }

  setMode(mode: Mode): void {
    this.#ready = mode === "ready";
  }
}

/// A handle on an [`AppState`] that does not keep it alive.
export class WeakAppState {
  readonly #ref: WeakRef<AppState>;

  constructor(state: AppState) {
    this.#ref = new WeakRef(state);
  }

  /// The state, while something else still holds it.
  upgrade(): AppState | undefined {
    return this.#ref.deref();
  }
}
