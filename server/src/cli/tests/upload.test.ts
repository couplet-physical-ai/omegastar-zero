// `--file` uploads through the real Docs routes. Skips when `OMZ_TEST_DATABASE_URL` is unset.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { Actor, AppState, Config, module, OmzError, type Authenticator } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { router } from "../../server/index.ts";
import * as modules from "../../server/modules.ts";
import {
  Command,
  debugArgs,
  execute,
  handlerOf,
  Listener,
  lossy,
  type Pool,
  scalar,
  uuidFromU128,
  type Value,
} from "./support-modules/harness.ts";

const OWNER = uuidFromU128(0xadan);

const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  if (value === "Bearer omz_k_test") {
    return Promise.resolve(Actor.user({ id: OWNER, email: "ada@example.org", roles: ["admin"] }));
  }
  if (value !== null) return Promise.reject(OmzError.unauthorized());
  return Promise.resolve(Actor.anonymous());
};

async function omzero(url: string, home: string, args: string[]): Promise<Value> {
  const command = new Command()
    .args(["--json"])
    .args(args)
    .env("HOME", home)
    .env("XDG_CONFIG_HOME", join(home, "config"))
    .env("XDG_CACHE_HOME", join(home, "cache"))
    .env("OMZ_URL", url)
    .env("OMZ_API_KEY", "omz_k_test")
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT");
  const output = await command.output();
  const stdout = lossy(output.stdout);
  expect(output.success, `${debugArgs(args)}: ${lossy(output.stderr)}`).toBe(true);
  return JSON.parse(stdout);
}

interface Docs {
  baseUrl: string;
  pool: Pool;
  db: TempDb;
  listener: Listener;
}

/// Serves Docs (enabled) and MCP on a new database; the base URL, the pool, the database and the listener.
async function docsServer(): Promise<Docs | undefined> {
  const db = await TempDb.create();
  if (db === null) {
    return undefined;
  }
  let started: Listener | undefined;
  try {
    const state = AppState.new(
      Config.default(),
      modules.all().filter((spec) => ["access", "people", "docs", "mcp"].includes(spec.id)),
      authenticate,
    );
    await state.attachDb(await db.connect());
    await module.setState(state, "docs", "enabled");
    const pool = state.db().pool();
    await execute(
      pool,
      "INSERT INTO omz.people (id, email, name, active) VALUES ($1, 'ada@example.org', 'Ada', true)",
      [OWNER],
    );
    const listener = Listener.bind("127.0.0.1", 0);
    started = listener;
    const baseUrl = `http://${listener.localAddr()}`;
    listener.serve(handlerOf(await router(state)));
    return { baseUrl, pool, db, listener };
  } catch (error) {
    // A start that fails halfway leaves no database behind.
    await started?.stop();
    await db.drop();
    throw error;
  }
}

test(
  "file_flags_upload_a_docs_attachment",
  async () => {
    const docs = await docsServer();
    if (docs === undefined) {
      return;
    }
    const { baseUrl, pool, db, listener } = docs;
    const home = mkdtempSync(join(tmpdir(), "omz-home-"));
    try {
      const space = `{"key":"TEAM","name":"Team"}`;
      await omzero(baseUrl, home, ["docs", "space", "create", "--data", space]);
      const pageBody = `{"space_key":"TEAM","title":"Plan","format":"markdown","content":"hello"}`;
      const page = await omzero(baseUrl, home, ["docs", "page", "create", "--data", pageBody]);
      const pageId: string = page.id;
      expect(typeof pageId).toBe("string");
      const file = join(home, "notes.txt");
      writeFileSync(file, "first notes");
      const flag = `file=@${file}`;
      const uploaded = await omzero(baseUrl, home, ["docs", "attachment", "upload", pageId, "--file", flag]);
      expect([uploaded.filename, uploaded.mime, uploaded.size], JSON.stringify(uploaded)).toEqual([
        "notes.txt",
        "text/plain",
        11,
      ]);
      const stored = (await scalar(
        pool,
        "SELECT b.bytes FROM omz.docs_page_attachments a " +
          "JOIN omz.docs_files f ON f.id = a.blob_id JOIN omz.docs_blobs b ON b.sha256 = f.sha256 " +
          "WHERE a.page_id = $1::uuid",
        [pageId],
      )) as Uint8Array;
      expect([...stored]).toEqual([...new TextEncoder().encode("first notes")]);

      await pool.end();
    } finally {
      rmSync(home, { recursive: true, force: true });
      await listener.stop();
      await db.drop();
    }
  },
  120_000,
);
