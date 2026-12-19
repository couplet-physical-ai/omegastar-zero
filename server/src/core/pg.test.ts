//! Port of crates/omz-core/tests/pg.rs. Every test makes its own database next to `OMZ_TEST_DATABASE_URL`
//! and returns early when it is unset.

import { describe, expect, test } from "bun:test";

import { Actor } from "./actor.ts";
import * as audit from "./audit.ts";
import { Db } from "./db.ts";
import { OmzError } from "./error.ts";
import { newId } from "./ids.ts";
import { setState } from "./module.ts";
import * as settings from "./settings.ts";
import type { AppState } from "./state.ts";
import { spec, TempDb, testState } from "./testing.ts";

async function attached(url: string): Promise<AppState> {
  const state = testState([spec("people", true), spec("docs", false)]);
  await state.attachDb(await Db.connect(url));
  return state;
}

async function versions(db: Db): Promise<number[]> {
  const rows = await db.sql.unsafe("SELECT version FROM omz._sqlx_migrations ORDER BY version");
  return rows.map((row) => Number(row["version"]));
}

async function caught(run: () => Promise<unknown>): Promise<OmzError | undefined> {
  try {
    await run();
  } catch (error) {
    return OmzError.from(error);
  }
  return undefined;
}

/// Runs `body` with a fresh database and drops it (and every pool `body` opened through `track`) after.
async function withTemp(body: (temp: TempDb, track: (state: AppState) => AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const states: AppState[] = [];
  try {
    await body(temp, (state) => {
      states.push(state);
      return state;
    });
  } finally {
    for (const state of states) await state.dbIfAttached()?.close(0);
    await temp.drop();
  }
}

describe("core on PostgreSQL", () => {
  test("attach migrates and enters ready mode only after setup", async () => {
    await withTemp(async (temp, track) => {
      const state = track(await attached(temp.url));
      const db = state.db();
      expect(await versions(db)).toEqual([1000]);
      expect(state.mode()).toBe("setup");
      const second = await Db.connect(temp.url);
      const again = await caught(() => state.attachDb(second));
      await second.close(0);
      expect(again?.kind).toBe("conflict");
      expect(again?.code).toBe("database_already_set");

      await settings.set(db.sql, settings.SETUP_COMPLETE, true);
      expect(track(await attached(temp.url)).mode()).toBe("ready");
    });
  });

  test("settings round trip and overwrite", async () => {
    await withTemp(async (temp, track) => {
      const sql = track(await attached(temp.url)).db().sql;
      expect(await settings.get(sql, "theme")).toBeUndefined();
      await settings.set(sql, "theme", { mode: "dark" });
      await settings.set(sql, "theme", { mode: "light" });
      expect(await settings.get(sql, "theme")).toEqual({ mode: "light" });
    });
  });

  test("audit records who did what to what", async () => {
    await withTemp(async (temp, track) => {
      const sql = track(await attached(temp.url)).db().sql;
      const owner = newId();
      const actor = Actor.apiKey({ key_id: newId(), owner, scopes: [] });
      const id = await audit.record(sql, actor, "people.update", "person:42", { a: 1 });
      const [row] = await sql.unsafe(
        "SELECT actor_kind, actor_id, action, target, data FROM omz.audit_log WHERE id = $1",
        [id],
      );
      expect({ ...row }).toEqual({
        actor_kind: "api_key",
        actor_id: owner,
        action: "people.update",
        target: "person:42",
        data: { a: 1 },
      });
    });
  });

  test("module states persist across restarts", async () => {
    await withTemp(async (temp, track) => {
      const state = track(await attached(temp.url));
      const stored = await state.db().sql.unsafe("SELECT id, enabled FROM omz.modules ORDER BY id");
      expect(stored.map((row) => [row["id"], row["enabled"]])).toEqual([
        ["docs", false],
        ["people", true],
      ]);
      await setState(state, "docs", "enabled");
      await setState(state, "people", "disabled");
      expect(state.module("docs")?.state()).toBe("enabled");
      const missing = await caught(() => setState(state, "nope", "enabled"));
      expect(missing?.kind).toBe("not_found");
      expect(missing?.what).toBe("module");

      const restarted = track(await attached(temp.url));
      expect(restarted.module("docs")?.state()).toBe("enabled");
      expect(restarted.module("people")?.state()).toBe("disabled");
    });
  });

  test("constraint violations answer 4xx", async () => {
    await withTemp(async (temp, track) => {
      const sql = track(await attached(temp.url)).db().sql;
      for (const statement of [
        "CREATE TABLE parent (id int PRIMARY KEY)",
        "CREATE TABLE child (parent int REFERENCES parent)",
        "INSERT INTO parent VALUES (1)",
      ]) {
        await sql.unsafe(statement);
      }
      const duplicate = await caught(() => sql.unsafe("INSERT INTO parent VALUES (1)"));
      expect(duplicate?.status()).toBe(409);
      expect(duplicate?.body().error.code).toBe("already_exists");
      const dangling = await caught(() => sql.unsafe("INSERT INTO child VALUES (2)"));
      expect(dangling?.status()).toBe(422);
      expect(dangling?.body().error.code).toBe("invalid_reference");
    });
  });

  test("connect rejects a bad url", async () => {
    const error = await caught(() => Db.connect("mysql://nope"));
    expect(error?.kind).toBe("db");
  });
});
