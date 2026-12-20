// PostgreSQL tests for storage, key, and backup behavior. Shared helpers come from `./harness.ts`.
// `usesTls` and `tlsServiceUrl` are local because only these tests use them.
// Where Rust connected a `PgPool` to a connection string, these tests connect postgres.js to it.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

import { clientOptions, ModuleState, newId, parsePgUrl, type Sql } from "../../../core/index.ts";
import { TempRole } from "../../../core/testing.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { type Access, provision, purge, roleName, serverUrl, serviceUrl } from "../database.ts";
import * as engines from "../engines.ts";
import * as install from "../install.ts";
import * as store from "../store.ts";
import { signer } from "../token.ts";
import {
  ADMIN_USER,
  audited,
  backUp,
  call,
  type Harness,
  harness,
  harnessOn,
  KEEPING,
  listen,
  manifest,
  notes,
  RECORDING,
  running,
  sql,
  TempDb,
} from "./harness.ts";

/** How long one of these tests may run: backups start `pg_dump`, `pg_restore` and `psql`. */
const LIMIT_MS = 120_000;

/**
 * Connects to `url` as `PgPool::connect(url)` did.
 * It reads URL parameters as sqlx did, including `sslmode`, `sslrootcert`, `options`, and others.
 * Core's `clientOptions` negotiates TLS. The connection omits the server pool's `search_path`.
 */
function connect(url: string): Sql {
  const parsed = parsePgUrl(url);
  const options = clientOptions(parsed);
  const connection = { ...(options.connection as Record<string, string>) };
  delete connection["search_path"];
  if (parsed.options === undefined) delete connection["options"];
  else connection["options"] = parsed.options;
  return postgres({ ...options, connection, max: 1, connect_timeout: 10, onnotice: () => {} }) as unknown as Sql;
}

/** One value of the first row of `text` (`sqlx::query_scalar(..).fetch_one`). */
async function scalar<T>(pool: Sql, text: string, params: unknown[] = []): Promise<T> {
  const rows = await pool.unsafe(text, params as never[]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no row from ${text}`);
  return Object.values(row)[0] as T;
}

/** Whether the connection `pool` hands out uses TLS. */
async function usesTls(pool: Sql): Promise<boolean> {
  return scalar<boolean>(
    pool,
    "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
  );
}

/** The `DATABASE_URL` service `zztls` starts with when its manifest names `driver`. */
async function tlsServiceUrl(h: Harness, access: Access, driver: string): Promise<string> {
  const pool = h.state.db().pool();
  const wanted = manifest("zztls", { database: true, database_driver: driver });
  await store.save(pool, wanted, store.Source.Inline, 17556, access);
  const row = await store.get(pool, "zztls");
  const vars = new Map(await install.environment(h.state, row, "t"));
  const url = vars.get("DATABASE_URL");
  if (url === undefined) throw new Error("no DATABASE_URL");
  return url;
}

/** `<id>/<file>` of every backup a list answer names, in its order. */
function files(body: { items: { id: string; file: string }[] }): string[] {
  return body.items.map((b) => `${b.id}/${b.file}`);
}

describe("services storage and backups (PostgreSQL)", () => {
  test(
    "without_createrole_a_module_shares_the_server_s_user_in_its_own_schema",
    async () => {
      const made = await TempDb.create();
      if (made === null) return;
      await using temp = made;
      // Rust created `<name>_plain` by hand with `CREATE ROLE … LOGIN PASSWORD 'pw' NOCREATEROLE`.
      // Here, core's `TempRole` creates the test's login role with `NOCREATEROLE` and grants it to the test user.
      // That grant lets a user with only `CREATEROLE` assign it a database on PostgreSQL 16+.
      // Cleanup drops this role after the database.
      const role = await TempRole.create();
      if (role === null) return;
      temp.dropAfter(role);
      const user = role.name;
      await temp.admin`ALTER DATABASE ${temp.admin(temp.name)} OWNER TO ${temp.admin(user)}`;
      const plain = new URL(role.url(temp.name));
      const h = await harnessOn(temp, plain.href);
      const pool = h.state.db().pool();
      const access = await provision(h.state, "zzshared", "unused");
      expect(access).toEqual({ kind: "shared" });
      const schema = await scalar<boolean>(
        pool,
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zzshared')",
      );
      expect(schema).toBe(true);
      const server = serverUrl(h.state);
      const url = serviceUrl(server, "zzshared", access, "unused", []);
      expect(url).not.toBeNull();
      expect(url!.username).toBe(user);
      const shared = connect(url!.href);
      try {
        await shared.unsafe("CREATE TABLE notes (id int)");
        const placed = await scalar<string>(
          shared,
          "SELECT table_schema::text FROM information_schema.tables WHERE table_name = 'notes'",
        );
        expect(placed).toBe("zzshared");
      } finally {
        await shared.end({ timeout: 5 });
      }
      await purge(h.state, "zzshared", access);
      await h.temp.drop();
      const admin = connect(process.env["OMZ_TEST_DATABASE_URL"] ?? "");
      try {
        const left = await scalar<number>(admin, "SELECT count(*)::int FROM pg_roles WHERE rolname = $1", [user]);
        expect(left, "the test's own role goes with its database").toBe(0);
      } finally {
        await admin.end({ timeout: 5 });
      }
    },
    LIMIT_MS,
  );

  test(
    "a_quote_in_a_password_stays_inside_it",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const access = await provision(h.state, "zzquote", "it's");
      const server = serverUrl(h.state);
      const url = serviceUrl(server, "zzquote", access, "it's", []);
      expect(url).not.toBeNull();
      const pool = connect(url!.href);
      try {
        await pool.unsafe("SELECT 1");
      } finally {
        await pool.end({ timeout: 5 });
      }
      await purge(h.state, "zzquote", access);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "a_service_reaches_its_schema_over_the_servers_tls",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const tls = await engines.databaseTls(h.state);
      const serverTls = await usesTls(h.state.db().pool());
      expect(serverTls, engines.engineTlsDebug(tls)).toBe(tls.kind !== "off");
      const password = await store.ensureSecret(h.state, "zztls", store.DB_PASSWORD);
      const access = await provision(h.state, "zztls", password);
      const libpq = await tlsServiceUrl(h, access, "libpq");
      const service = connect(libpq);
      try {
        expect(await usesTls(service), libpq).toBe(serverTls);
      } finally {
        await service.end({ timeout: 5 });
      }
      const node = await tlsServiceUrl(h, access, "node-postgres");
      const mode =
        tls.kind === "off" ? "sslmode=disable" : tls.kind === "no_verify" ? "sslmode=no-verify" : "sslmode=verify-";
      expect(node.includes(mode), node).toBe(true);
      await purge(h.state, "zztls", access);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "each_server_seals_secrets_with_its_own_key",
    async () => {
      const one = await harness();
      const two = await harness();
      if (one === null || two === null) return;
      await using oneTemp = one.temp;
      await using twoTemp = two.temp;
      const secret = new TextEncoder().encode("top secret");
      const sealed = await encrypt(one.state, secret);
      expect(await decrypt(one.state, sealed)).toEqual(secret);
      let opened = true;
      try {
        await decrypt(two.state, sealed);
      } catch {
        opened = false;
      }
      expect(opened).toBe(false);
      expect(await encrypt(one.state, secret)).not.toEqual(sealed);
      await oneTemp.drop();
      await twoTemp.drop();
    },
    LIMIT_MS,
  );

  test(
    "the_store_keeps_ports_and_the_module_s_identity",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const pool = h.state.db().pool();
      expect(await store.ports(pool)).toEqual([]);
      for (const [id, port] of [
        ["zzone", 17_501],
        ["zztwo", 17_502],
      ] as const) {
        await store.save(pool, manifest(id, {}), store.Source.Inline, port, null);
      }
      const ports = await store.ports(pool);
      ports.sort((a, b) => a - b);
      expect(ports).toEqual([17_501, 17_502]);
      const [user, key] = [newId(), newId()];
      await store.setIdentity(pool, "zzone", user, key);
      const row = await store.get(pool, "zzone");
      expect([row.service_user, row.token_key]).toEqual([user, key]);
      expect((await store.get(pool, "zztwo")).service_user).toBeNull();
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "one_signing_key_per_database_whoever_makes_it_first",
    async () => {
      const one = await harness();
      const two = await harness();
      if (one === null || two === null) return;
      await using oneTemp = one.temp;
      await using twoTemp = two.temp;
      const first = (await signer(one.state)).jwks();
      const other = (await signer(two.state)).jwks();
      expect(first).not.toEqual(other);
      const [status, , served] = await call(one.app, "GET", "/.well-known/jwks.json", null);
      expect([status, served]).toEqual([200, first]);
      await oneTemp.drop();
      await twoTemp.drop();
    },
    LIMIT_MS,
  );

  test(
    "a_test_that_stops_early_leaves_no_database_or_role_behind",
    async () => {
      const temp = await TempDb.create();
      if (temp === null) return;
      const role = roleName("zzleft", temp.name);
      const [admin, name] = [temp.admin, temp.name];
      try {
        await admin`CREATE ROLE ${admin(role)}`;
        // Rust's `drop(temp)`: the cleanup a test that stops early gets.
        await temp[Symbol.asyncDispose]();
        const rows = await admin.unsafe(
          "SELECT (SELECT count(*) FROM pg_database WHERE datname = $1)::int AS databases, " +
            "(SELECT count(*) FROM pg_roles WHERE rolname = $2)::int AS roles",
          [name, role],
        );
        const left = rows[0] as { databases: number; roles: number } | undefined;
        expect([left?.databases, left?.roles]).toEqual([0, 0]);
      } finally {
        await temp[Symbol.asyncDispose]();
        await admin.end({ timeout: 5 });
      }
    },
    LIMIT_MS,
  );

  test(
    "an_engine_database_is_provisioned_once_and_found_again",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const db = await engines.provisionDatabase(h.state, "zzengine");
      expect(db.name).toBe(`${temp.name}_zzengine`);
      expect(db.role).toBe(roleName("zzengine", temp.name));
      const again = await engines.provisionDatabase(h.state, "zzengine");
      expect(again).toEqual(db);
      const found = await engines.engineDatabase(h.state, "zzengine");
      expect(found).toEqual(db);
      const none = await engines.engineDatabase(h.state, "zzother");
      expect(none).toBeNull();
      let refused = false;
      try {
        await engines.provisionDatabase(h.state, "Bad Id");
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "an_engine_database_is_backed_up_and_restored_while_the_engine_is_stopped",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      engines.register(RECORDING);
      const db = await engines.provisionDatabase(h.state, "zzengine");
      const made = db.url(serverUrl(h.state));
      expect(made).not.toBeNull();
      const url = made!.href;
      const own = connect(url);
      let file: string;
      try {
        await sql(own, "CREATE TABLE notes (body text)");
        await sql(own, "INSERT INTO notes VALUES ('kept')");
        file = await backUp(h, "zzengine");
        expect(RECORDING.calls(), "a backup leaves the engine running").toEqual([]);
        await sql(own, "INSERT INTO notes VALUES ('lost')");
      } finally {
        await own.end({ timeout: 5 });
      }
      const body = { file };
      const restoreUri = "/api/v1/services/zzengine/restore";
      const [status, , restored] = await call(h.app, "POST", restoreUri, ADMIN_USER, body);
      expect(status, JSON.stringify(restored)).toBe(200);
      expect(restored["file"]).toEqual(file);
      expect(RECORDING.calls()).toEqual(["stop", "start"]);
      expect(await notes(url)).toEqual(["kept"]);
      const logsUri = "/api/v1/services/zzengine/logs?lines=7";
      const [logStatus, , logs] = await call(h.app, "GET", logsUri, ADMIN_USER);
      expect([logStatus, logs]).toEqual([200, { text: "engine said 7" }]);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "an_engine_with_its_own_data_writes_and_reads_its_backups_itself",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      engines.register(KEEPING);
      const file = await backUp(h, "zzkeeping");
      const path = join(h.data, "backups/zzkeeping", file);
      expect(readFileSync(path, "utf8")).toBe("the engine's own archive");
      const body = { file };
      const uri = "/api/v1/services/zzkeeping/restore";
      const [status, , restored] = await call(h.app, "POST", uri, ADMIN_USER, body);
      expect(status, JSON.stringify(restored)).toBe(200);
      expect(restored["id"]).toEqual("zzkeeping");
      expect(restored["file"]).toEqual(file);
      expect(KEEPING.restored).toEqual(["the engine's own archive"]);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "backups_and_restores_refuse_members_strange_files_and_unknown_modules",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      engines.register(RECORDING);
      await engines.provisionDatabase(h.state, "zzengine");
      const restore = "/api/v1/services/zzengine/restore";
      const member = "Bearer user:member";
      const cases: [string, unknown, string | null, number][] = [
        ["/api/v1/services/zzengine/backups", null, member, 403],
        [restore, { file: "x.dump" }, member, 403],
        [restore, { file: "../x.dump" }, ADMIN_USER, 400],
        [restore, { file: "zzengine-1.dump" }, ADMIN_USER, 404],
        [restore, {}, ADMIN_USER, 400],
        ["/api/v1/services/zznothing/backups", null, ADMIN_USER, 404],
      ];
      for (const [path, body, auth, expected] of cases) {
        const [status, , answer] = await call(h.app, "POST", path, auth, body);
        expect(status, `${path}: ${JSON.stringify(answer)}`).toBe(expected);
      }
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "a_service_module_backup_holds_its_schema_only",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const pool = h.state.db().pool();
      await running(h.state, manifest("zzplain", {}), 1);
      const uri = "/api/v1/services/zzplain/backups";
      const [status, , answer] = await call(h.app, "POST", uri, ADMIN_USER);
      expect(status, JSON.stringify(answer)).toBe(400);
      expect(answer["error"]["code"]).toEqual("no_module_data");

      const access = await provision(h.state, "zzdata", "pw");
      await running(h.state, manifest("zzdata", { database: true }), 2);
      await sql(pool, "CREATE TABLE zzdata.items (n int)");
      const file = await backUp(h, "zzdata");
      const path = join(h.data, "backups/zzdata", file);
      const listed = Bun.spawnSync(["pg_restore", "--list", path], { timeout: 60_000, stdin: "ignore" });
      const listing = new TextDecoder("utf-8", { fatal: false }).decode(listed.stdout);
      expect(listing.includes("TABLE zzdata items"), listing).toBe(true);
      expect(listing.includes("services_modules"), listing).toBe(false);
      await purge(h.state, "zzdata", access);
      await temp.drop();
    },
    LIMIT_MS,
  );

  // Not in the Rust tests. v0.2.5 started a module's process after a restore even when the module was off, and left
  // its status as it was.
  test(
    "a_restore_starts_only_a_module_that_is_on_and_records_its_health",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const pool = h.state.db().pool();
      const id = "zzback";
      // A binary module: systemctl writes down its calls, and a fake answers the health path on the module's port.
      const bin = join(h.data, "bin");
      mkdirSync(bin);
      const calls = join(h.data, "systemctl.log");
      writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
      const port = listen({ fetch: () => new Response("ok") });
      const path = process.env["PATH"];
      process.env["PATH"] = `${bin}:${path ?? ""}`;
      try {
        const access = await provision(h.state, id, "pw");
        const runtime = { binary: "/nonexistent/svc", health: "/healthz" };
        await running(h.state, manifest(id, { database: true, runtime }), port);
        await sql(pool, `CREATE TABLE ${id}.items (n int)`);
        const file = await backUp(h, id);
        const restore = async (): Promise<number> =>
          (await call(h.app, "POST", `/api/v1/services/${id}/restore`, ADMIN_USER, { file }))[0];
        const started = (): string[] =>
          (existsSync(calls) ? readFileSync(calls, "utf8") : "").split("\n").filter((line) => line.includes("--now"));
        await store.setEnabled(pool, id, ModuleState.from(false));
        await store.setStatus(pool, id, "stopped", "");
        expect(await restore()).toBe(200);
        expect(started(), "a module that is off stays off").toEqual([]);
        expect(store.rowStatus(await store.get(pool, id))).toBe("stopped");
        await store.setEnabled(pool, id, ModuleState.from(true));
        await store.setStatus(pool, id, "unhealthy", "");
        expect(await restore()).toBe(200);
        expect(started()).toEqual([`enable --now omz-svc-${id}.service`]);
        expect(store.rowStatus(await store.get(pool, id)), "its status follows the health check").toBe("running");
        await purge(h.state, id, access);
      } finally {
        process.env["PATH"] = path;
      }
      await temp.drop();
    },
  );

  test(
    "backups_are_listed_newest_first_and_deleted_one_by_one",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      engines.register(KEEPING);
      const older = await backUp(h, "zzkeeping");
      await Bun.sleep(5);
      const newer = await backUp(h, "zzkeeping");
      mkdirSync(join(h.data, "backups/zzkeeping/sub"), { recursive: true });
      writeFileSync(join(h.data, "backups/zzkeeping/notes.txt"), "x");
      writeFileSync(join(h.data, "backups/README"), "x");
      const list = "/api/v1/services/backups";
      const member = "Bearer user:member";
      const [forbidden] = await call(h.app, "GET", list, member);
      expect(forbidden).toBe(403);
      const [status, , body] = await call(h.app, "GET", list, ADMIN_USER);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(files(body)).toEqual([`zzkeeping/${newer}`, `zzkeeping/${older}`]);
      expect(body["items"][0]["bytes"] as number).toBeGreaterThan(0);
      const one = `${list}?module=zzother`;
      const [, , otherBody] = await call(h.app, "GET", one, ADMIN_USER);
      expect(files(otherBody)).toEqual([]);

      const gone = `/api/v1/services/zzkeeping/backups/${older}`;
      const [memberDelete] = await call(h.app, "DELETE", gone, member);
      expect(memberDelete).toBe(403);
      for (const [uri, expected] of [
        ["/api/v1/services/zzkeeping/backups/notes.txt", 400],
        ["/api/v1/services/zzkeeping/backups/zzkeeping-1.dump", 404],
        // Known gap: Rust answered 400 here (`{id}` = `..` reached the handler, pg_tests.rs 2162-2165). Bun
        // normalizes `%2E%2E` into a `..` path step before routing (in Bun.serve too), so the request becomes
        // `/api/v1/backups/..-1.dump` and no route answers it.
        ["/api/v1/services/%2E%2E/backups/..-1.dump", 404],
      ] as const) {
        const [refused, , answer] = await call(h.app, "DELETE", uri, ADMIN_USER);
        expect(refused, `${uri}: ${JSON.stringify(answer)}`).toBe(expected);
      }
      const [deleted] = await call(h.app, "DELETE", gone, ADMIN_USER);
      expect(deleted).toBe(204);
      expect(existsSync(join(h.data, "backups/zzkeeping", older))).toBe(false);
      const [, , after] = await call(h.app, "GET", list, ADMIN_USER);
      expect(files(after)).toEqual([`zzkeeping/${newer}`]);
      const [again] = await call(h.app, "DELETE", gone, ADMIN_USER);
      expect(again).toBe(404);
      const pool = h.state.db().pool();
      expect(await audited(pool, "services.backup_deleted")).toEqual([["services:zzkeeping", { file: older }]]);
      await temp.drop();
    },
    LIMIT_MS,
  );

  test(
    "a_server_without_backups_lists_none",
    async () => {
      const h = await harness();
      if (h === null) return;
      await using temp = h.temp;
      const [status, , body] = await call(h.app, "GET", "/api/v1/services/backups", ADMIN_USER);
      expect(status).toBe(200);
      expect(body).toEqual({ items: [], next_cursor: null });
      await temp.drop();
    },
    LIMIT_MS,
  );
});
