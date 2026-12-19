import { describe, expect, test } from "bun:test";
import postgres from "postgres";

import { TempDb, TempRole } from "./testing.ts";

describe("TempDb", () => {
  test("a template copies its database; null takes the server default", async () => {
    const source = await TempDb.create({ template: null });
    if (source === null) return;
    let copy: TempDb | null = null;
    let plain: TempDb | null = null;
    try {
      const db = await source.connect();
      await db.sql.unsafe("CREATE TABLE public.marker (id int)");
      await db.close();
      copy = await TempDb.create({ template: source.name });
      plain = await TempDb.create({ template: null });
      for (const [temp, expected] of [
        [copy, 1],
        [plain, 0],
      ] as const) {
        const conn = await temp!.connect();
        const [row] = await conn.sql.unsafe("SELECT count(*)::int AS n FROM pg_tables WHERE tablename = 'marker'");
        expect(row?.["n"]).toBe(expected);
        await conn.close();
      }
    } finally {
      await copy?.drop();
      await plain?.drop();
      await source.drop();
    }
  });

  test("a template must be a plain name", async () => {
    if (!process.env["OMZ_TEST_DATABASE_URL"]) return;
    expect(TempDb.create({ template: "x; DROP" })).rejects.toThrow("plain database name");
  });

  test("drop ends the role's own sessions still open in it", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    await db.sql.unsafe("SELECT 1");
    // The pool stays open: drop must still succeed.
    await temp.drop();
    await db.close().catch(() => {});
  });
});

describe("TempRole", () => {
  test("a role of its own signs in, owns a database and drops with its sessions open", async () => {
    const role = await TempRole.create();
    if (role === null) return;
    const temp = await TempDb.create();
    try {
      const sql = postgres(role.url(temp!.name), { max: 1, onnotice: () => {}, connect_timeout: 10 });
      const [row] = await sql.unsafe("SELECT current_user AS who");
      expect(row?.["who"]).toBe(role.name);
      await sql.unsafe("CREATE TABLE public.mine (id int)").catch(() => {});
      // The session stays open: both drops must still succeed.
      await temp!.drop();
      await role.drop();
      await sql.end({ timeout: 0 }).catch(() => {});
    } catch (error) {
      await temp?.drop().catch(() => {});
      await role.drop().catch(() => {});
      throw error;
    }
  });
});

describe("TempDb settings", () => {
  test("encoding, collation and an owner role", async () => {
    const role = await TempRole.create();
    if (role === null) return;
    const temp = await TempDb.create({
      template: "template0",
      encoding: "SQL_ASCII",
      lcCollate: "C",
      lcCtype: "C",
      owner: role.name,
    });
    try {
      const db = await temp!.connect();
      const [row] = await db.sql.unsafe(
        "SELECT pg_encoding_to_char(encoding) AS enc, datcollate, datctype, pg_get_userbyid(datdba) AS owner " +
          "FROM pg_database WHERE datname = current_database()",
      );
      expect({ ...row }).toEqual({ enc: "SQL_ASCII", datcollate: "C", datctype: "C", owner: role.name });
      await db.close();
    } finally {
      // The role goes first: it drops the databases it owns.
      await role.drop();
      await temp?.drop();
    }
  });

  test("settings must be plain values", async () => {
    if (!process.env["OMZ_TEST_DATABASE_URL"]) return;
    expect(TempDb.create({ encoding: "UTF8'; DROP" })).rejects.toThrow("plain setting value");
    expect(TempDb.create({ owner: "a b" })).rejects.toThrow("plain role name");
  });
});

describe("TempDb names", () => {
  test("an exact name is created, refused while it exists, and dropped the same way", async () => {
    if (!process.env["OMZ_TEST_DATABASE_URL"]) return;
    const name = `omz_t_fixed_${Date.now().toString(36)}`;
    const temp = await TempDb.create({ name });
    try {
      expect(temp?.name).toBe(name);
      expect(temp?.url.endsWith(`/${name}`)).toBe(true);
      const error = await TempDb.create({ name }).catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("42P04");
      const db = await temp!.connect();
      await db.sql.unsafe("SELECT 1");
      // Still connected: drop must succeed.
      await temp!.drop();
      await db.close().catch(() => {});
      const again = await TempDb.create({ name });
      await again?.drop();
    } catch (error) {
      await temp?.drop().catch(() => {});
      throw error;
    }
    expect(TempDb.create({ name: "Bad-Name" })).rejects.toThrow("plain database name");
  });
});

