import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppState, Config, Db, settings, setupAuthenticator } from "../core/index.ts";
import { TempDb } from "../core/testing.ts";
import { LOCK_SETTING, LockSchema, writeLock } from "../modules/identity/lock.ts";
import { googleLockOff, LOCK_OFF_ACTION } from "./google_lock_off.ts";

describe("server google-lock-off", () => {
  test("only root may turn the lock off", async () => {
    const refused = await googleLockOff("/nonexistent/server.toml", 1000).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
  });

  test("as root it turns the lock off in the database and records it, even when Keycloak cannot be reached", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const dir = mkdtempSync(join(tmpdir(), "omz-lock-off-"));
    try {
      const path = join(dir, "server.toml");
      writeFileSync(path, `database_url = ${JSON.stringify(db.url)}\n[keycloak]\nurl = "http://127.0.0.1:1/kc"\n`);
      const conn = await Db.connect(db.url);
      try {
        const state = AppState.new(Config.default(), [], setupAuthenticator);
        await state.attachDb(conn);
        await writeLock(conn.sql, { enabled: true, domains: ["example.com"] });
        // Keycloak is down: the database side still goes off, and the command says Keycloak is left.
        const failed = await googleLockOff(path, 0).catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(Error);
        expect(await settings.get(conn.sql, LOCK_SETTING, LockSchema)).toEqual({ enabled: false, domains: ["example.com"] });
        const recorded = async () =>
          (await conn.sql.unsafe("SELECT actor_kind, action, target FROM omz.audit_log WHERE action = $1", [LOCK_OFF_ACTION])).map(
            (row) => [row["actor_kind"], row["target"]],
          );
        expect(await recorded()).toEqual([["local_root", LOCK_SETTING]]);
        // Run again once it is off: no second record, and Keycloak is still tried (here it is still down).
        const again = await googleLockOff(path, 0).catch((error: unknown) => error);
        expect(again).toBeInstanceOf(Error);
        expect(await recorded()).toEqual([["local_root", LOCK_SETTING]]);
      } finally {
        await conn.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    }
  });
});
