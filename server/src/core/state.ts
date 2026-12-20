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

/// Shared state of the running server, handed to every module's `routes(state)`.
export class AppState {
  readonly #config: Config;
  #db: Db | undefined;
  readonly #http: HttpClient;
  readonly #modules: Module[];
  readonly #authenticator: Authenticator;
  #membership: MembershipLookup | undefined;
  #ready = false;
  readonly #extensions = new Map<unknown, unknown>();

  /// Starts in setup mode with no database and every module in its default state.
  constructor(config: Config, specs: ModuleSpec[], authenticator: Authenticator) {
    this.#config = config;
    this.#http = new HttpClient();
    this.#modules = specs.map((spec) => new Module(spec));
    this.#authenticator = authenticator;
  }

  /// `AppState::new` in Rust.
  static new(config: Config, specs: ModuleSpec[], authenticator: Authenticator): AppState {
    return new AppState(config, specs, authenticator);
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
    for (const module of this.#modules) {
      if (module.spec.migrations !== null) migrators.push(module.spec.migrations);
    }
    try {
      await runMigrations(db.sql, migrators);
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

  modules(): readonly Module[] {
    return this.#modules;
  }

  module(id: string): Module | undefined {
    return this.#modules.find((module) => module.spec.id === id);
  }

  authenticator(): Authenticator {
    return this.#authenticator;
  }

  /// A handle that does not keep the state alive.
  downgrade(): WeakAppState {
    return new WeakAppState(this);
  }

  /// The state's one value for `key`, made by `init` on first use and shared from then on.
  /// Rust keyed these by type; pass one module-level `Symbol` (or a unique string) per kind of value.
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
