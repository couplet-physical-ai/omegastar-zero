//! A setup in a temporary directory, without the driver, for tests.
//!
//! Setup imports identity, people, vault, chat, and notify. This helper creates stand-ins for missing modules.
//! Each stand-in exports the names setup imports.
//!
//! A stand-in checks its first argument by calling `app.db()`. Before setup, that call fails with `not_ready`.
//! The stand-in then throws. Existing modules are never replaced.
//!
//! Setup modules load afterward. Test files import them with `await import(…)`.

import { mock } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AppState, Config, Secret, setupAuthenticator } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import type { Saved, Setup } from "./machine.ts";
import type { Step, StepId } from "./state.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "../..");

/// Every `.ts` file under `dir`, tests excluded.
function sources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "node_modules") files.push(...sources(path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

/// `import … from "./x"` and `export … from "./x"`, with the clause between.
const FROM = /(?:^|[;\s])(import|export)\s+([^;"]*?)\s*from\s*"(\.[^"]+)"/g;
/// `import "./x"`.
const BARE = /(?:^|[;\s])import\s*"(\.[^"]+)"/g;

/// Stand-ins for the modules setup imports that are not in this tree yet; see the file comment.
function standInForMissingModules(): void {
  const wanted = new Map<string, Set<string>>();
  const want = (from: string, specifier: string): Set<string> | undefined => {
    const target = resolve(dirname(from), specifier);
    if (existsSync(target) || !target.startsWith(SRC)) return undefined;
    let names = wanted.get(target);
    if (names === undefined) {
      names = new Set();
      wanted.set(target, names);
    }
    return names;
  };
  for (const file of [...sources(HERE), ...sources(join(SRC, "lib"))]) {
    const text = readFileSync(file, "utf8");
    for (const [, keyword, clause = "", specifier = ""] of text.matchAll(FROM)) {
      // `import type …` and `export type …` load nothing.
      if (/^type\s/.test(clause)) continue;
      const names = want(file, specifier);
      if (names === undefined) continue;
      const list = /\{([^}]*)\}/.exec(clause)?.[1];
      if (list !== undefined) {
        for (const part of list.split(",")) {
          const item = part.trim();
          if (item === "" || item.startsWith("type ")) continue;
          names.add(item.split(/\s+as\s+/)[0]?.trim() ?? item);
        }
      }
      const head = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
      if (keyword === "import" && head !== "" && !head.startsWith("*")) {
        names.add("default");
      }
    }
    for (const [, specifier = ""] of text.matchAll(BARE)) {
      want(file, specifier);
    }
  }
  for (const [target, names] of wanted) {
    const module = relative(SRC, target);
    const specifier = relative(HERE, target);
    const exports = Object.fromEntries([...names].map((name) => [name, standIn(module, name)]));
    void mock.module(specifier.startsWith(".") ? specifier : `./${specifier}`, () => exports);
  }
}

function standIn(module: string, name: string) {
  return function missing(...args: unknown[]): never {
    const app = args[0] as { db?: unknown } | undefined;
    if (typeof app === "object" && app !== null && typeof app.db === "function") {
      (app.db as () => unknown).call(app);
    }
    throw new Error(`${name} of ${module} is not in this tree yet`);
  };
}

standInForMissingModules();

const machine = await import("./machine.ts");
const state = await import("./state.ts");
const databaseMod = await import("./database.ts");
const tls = await import("./tls.ts");
const files = await import("./files.ts");
const x509 = await import("./x509.ts");

/// Every fixture uses this address and pinned pair, created once. Pair creation is async.
/// Each fixture gets a copy under its own `data_dir/tls`, so rotating one pair leaves the others alone.
const ADDRESS = "203.0.113.7";
const PINNED = await x509.createSimpleSelfSigned(tls.names([ADDRESS]));

export const TOKEN = "tok";
export const CODE = "OMZ1-test";

/// `tempfile::TempDir`: a fresh directory under the system temp dir, removed by [`TempDir.cleanup`].
export class TempDir {
  readonly #path: string;

  constructor(path?: string) {
    this.#path = path ?? mkdtempSync(join(tmpdir(), "omz-setup-"));
  }

  path(): string {
    return this.#path;
  }

  /// Removes the directory and everything in it (Rust removes it when the `TempDir` drops).
  cleanup(): void {
    rmSync(this.#path, { recursive: true, force: true });
  }

  toString(): string {
    return this.#path;
  }
}

/// `tempfile::tempdir()`.
export function tempdir(): TempDir {
  return new TempDir();
}

export interface Fixture {
  dir: TempDir;
  setup: Setup;
  /// Closes the database the setup attached, if any, and removes `dir`.
  cleanup(): Promise<void>;
}

export function steps(done: readonly StepId[]): Step[] {
  return state.StepId.ALL.map((id) => {
    const step = state.Step.new(id);
    if (done.includes(id)) {
      step.status = "done";
    }
    return step;
  });
}

export function config(dir: TempDir | string): Config {
  const made = Config.default();
  made.dataDir = typeof dir === "string" ? dir : dir.path();
  made.setupToken = new Secret(TOKEN);
  made.keycloak.adminPassword = new Secret("kcpw");
  made.vault.adminPassword = new Secret("vwtoken");
  made.acme.directory = "https://127.0.0.1:1/directory";
  return made;
}

export function fixtureWith(saved: Saved, configured: Config, dir: TempDir | string): Fixture {
  const temp = typeof dir === "string" ? new TempDir(dir) : dir;
  const address = ADDRESS;
  const pair = join(configured.dataDir, "tls");
  const missing = !existsSync(join(pair, "cert.pem")) || !existsSync(join(pair, "key.pem"));
  if ((configured.tlsCert === undefined || configured.tlsKey === undefined) && missing) {
    files.writePrivate(join(pair, "key.pem"), PINNED.key);
    files.writePrivate(join(pair, "cert.pem"), PINNED.cert);
  }
  const pinned = tls.load(configured);
  const app = AppState.new(configured, [], setupAuthenticator);
  const setup = new machine.Setup({
    app,
    configPath: join(temp.path(), "server.toml"),
    address,
    hosts: [address],
    pairingCode: CODE,
    tls: pinned,
    saved,
  });
  return {
    dir: temp,
    setup,
    async cleanup() {
      const db = app.dbIfAttached();
      if (db !== undefined) {
        await db.close(0);
      }
      temp.cleanup();
    },
  };
}

/// A setup whose `done` steps are done, before any database.
export function fixture(done: readonly StepId[]): Fixture {
  const dir = tempdir();
  const saved: Saved = { steps: steps(done), domain: null };
  return fixtureWith(saved, config(dir), dir);
}

/// A new empty database on the test server (a core [`TempDb`]) with the setup schemas.
/// Returns `undefined` when `OMZ_TEST_DATABASE_URL` is unset. Drop it with `drop()` once the test is done.
export async function database(): Promise<TempDb | undefined> {
  const db = await TempDb.create();
  if (db === null) {
    return undefined;
  }
  try {
    await databaseMod.prepare(databaseMod.Dsn.parse(db.url));
  } catch (error) {
    await db.drop();
    throw error;
  }
  return db;
}

/// [`fixture`] with a migrated database attached, or `undefined` without `OMZ_TEST_DATABASE_URL`.
/// Drop the database with `drop()` once the test is done.
export async function fixtureWithDb(done: readonly StepId[]): Promise<[Fixture, TempDb] | undefined> {
  const db = await database();
  if (db === undefined) {
    return undefined;
  }
  const fx = fixture(done);
  try {
    await fx.setup.app().attachDb(await db.connect());
  } catch (error) {
    await fx.cleanup();
    await db.drop();
    throw error;
  }
  return [fx, db];
}
