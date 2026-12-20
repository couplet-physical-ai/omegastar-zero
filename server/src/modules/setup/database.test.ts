import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { inspect } from "node:util";

import postgres from "postgres";

import { OmzError, SETUP_COMPLETE, settings } from "../../core/index.ts";
import { TempDb, TempRole, testState } from "../../core/testing.ts";
import {
  checkEncoding,
  checkVersion,
  connectionsWarning,
  Dsn,
  prepare,
  privilegesWarning,
  refuseLoopback,
  UrlParseError,
} from "./database.ts";
import { SetupError } from "./error.ts";

/// The `SetupError` `run` throws (synchronously or not).
async function failure(run: () => unknown): Promise<SetupError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SetupError) return error;
    throw error;
  }
  throw new Error("no error");
}

/// The TCP sockets of this process connected or connecting to `address:port` (IPv4), from /proc on Linux.
function ownSocketsTo(address: string, port: number): number {
  const own = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/fd/${fd}`))?.[1];
      if (inode !== undefined) own.add(inode);
    } catch {
      // Closed while we looked.
    }
  }
  const octets = address.split(".").map(Number).toReversed();
  const remote = `${octets.map((o) => o.toString(16).padStart(2, "0")).join("")}:${port.toString(16).padStart(4, "0")}`;
  let count = 0;
  for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[2]?.toUpperCase() === remote.toUpperCase() && own.has(fields[9] ?? "")) count += 1;
  }
  return count;
}

/// Waits up to `ms` for `ready`, failing the test when it never holds.
async function until(ready: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/// What `work` rejects with, and how long after `since` it did.
async function rejection(work: Promise<unknown>, since: () => number): Promise<{ reason: unknown; after: number }> {
  try {
    await work;
  } catch (reason) {
    return { reason, after: Date.now() - since() };
  }
  throw new Error("no error");
}

/// How `refuseLoopback` answers the connection string `text`: the status, kind, code and fields of its refusal.
function loopbackAnswer(text: string): unknown[] {
  try {
    refuseLoopback(Dsn.parse(text), "10.42.0.0/16");
  } catch (error) {
    if (!(error instanceof OmzError)) throw error;
    const body = error.body().error;
    return [text, error.status(), error.kind, body.code, Object.keys(body.fields ?? {})];
  }
  return [text, "accepted"];
}

describe("database", () => {
  test("parses and reshapes the connection string", () => {
    const dsn = Dsn.parse(" postgres://omz%40x:p%2Fw%3Ad@db.internal:6543/omz_db?sslmode=require ");
    expect(dsn.host).toBe("db.internal");
    expect(dsn.port).toBe(6543);
    expect(dsn.user).toBe("omz@x");
    expect(dsn.password).toBe("p/w:d");
    expect(dsn.database).toBe("omz_db");
    expect(dsn.sslmode).toBe("require");
    expect(dsn.jdbcUrl()).toBe("jdbc:postgresql://db.internal:6543/omz_db?sslmode=require");
    expect(dsn.vaultwardenUrl()).toBe(
      "postgresql://omz%40x:p%2Fw%3Ad@db.internal:6543/omz_db?options=-c%20search_path%3Dvault&sslmode=require",
    );
    expect(dsn.debug()).not.toContain("p/w");
    expect(inspect(dsn)).not.toContain("p/w");

    const plain = Dsn.parse("postgresql://u:pw@10.0.0.9/omz");
    expect(plain.port).toBe(5432);
    expect(plain.sslmode).toBeUndefined();
    expect(plain.jdbcUrl()).toBe("jdbc:postgresql://10.0.0.9:5432/omz");
    expect(plain.vaultwardenUrl()).toBe("postgresql://u:pw@10.0.0.9:5432/omz?options=-c%20search_path%3Dvault");
  });

  test("debug output hides the password", () => {
    const dsn = Dsn.parse("postgres://omz:s3cret@db.example.com:6432/work");
    expect(dsn.debug()).toBe("Dsn(omz@db.example.com:6432/work)");
    expect(inspect(dsn)).toBe("Dsn(omz@db.example.com:6432/work)");
  });

  test("old servers and few connections are reported", async () => {
    expect(() => checkVersion(140_000, "14.0")).not.toThrow();
    const old = await failure(() => checkVersion(139_999, "13.9"));
    expect(old.variant).toMatchObject({ kind: "DatabaseCheck", code: "database_too_old" });
    expect(() => checkEncoding("UTF8", "omz")).not.toThrow();
    for (const other of ["SQL_ASCII", "LATIN1"]) {
      const refused = await failure(() => checkEncoding(other, "omz"));
      if (refused.variant.kind !== "DatabaseCheck") throw new Error(`${other} was accepted`);
      expect(refused.variant.code).toBe("database_not_utf8");
      expect(refused.variant.message).toContain(other);
      expect(refused.variant.message).toContain("ENCODING 'UTF8'");
    }
    expect(privilegesWarning("omz", true)).toBeUndefined();
    expect(typeof privilegesWarning("omz", false)).toBe("string");
    expect(privilegesWarning('Omz "x"', false)).toContain('ALTER ROLE "Omz ""x""" CREATEROLE CREATEDB');
    expect(connectionsWarning(60)).toBeUndefined();
    expect(connectionsWarning(59)).toBe("warning: max_connections is 59, the services need about 60");
  });

  test("rejects incomplete strings", async () => {
    const syntax = await failure(() => Dsn.parse("nope"));
    expect(syntax.kind).toBe("DatabaseUrlSyntax");
    expect(syntax.variant.kind === "DatabaseUrlSyntax" && syntax.variant.source).toBeInstanceOf(UrlParseError);
    // The error message omits the URL, including its password.
    const secret = await failure(() => Dsn.parse("postgres://u:s3cret@[::1/db"));
    expect(secret.kind).toBe("DatabaseUrlSyntax");
    expect(secret.chain()).not.toContain("s3cret");
    for (const [text, reason] of [
      ["mysql://u:p@h/db", "the scheme must be postgres://"],
      ["postgres:///db", "no host"],
      ["postgres://h/db", "no user"],
      ["postgres://u:p@h", "no database name"],
      ["postgres://u:p@h/a/b", "no database name"],
    ] as const) {
      const error = await failure(() => Dsn.parse(text));
      expect([text, error.variant]).toEqual([text, { kind: "DatabaseUrl", reason }]);
    }
  });

  // The services run in K3s pods, where this machine's loopback is the pod's own.
  test("a database on this machine's loopback is refused on url", () => {
    for (const text of [
      "postgres://u:p@localhost/db",
      "postgres://u:p@LOCALHOST./db",
      "postgres://u:p@127.0.0.1/db",
      "postgres://u:p@127.1.2.3:5433/db",
      "postgres://u:p@[::1]/db",
      "postgres://u:p@[::ffff:127.0.0.1]/db",
      "postgres://u:p@0.0.0.0/db",
    ]) {
      expect(loopbackAnswer(text)).toEqual([text, 400, "invalid", "database_on_loopback", ["url"]]);
    }
    for (const text of [
      "postgres://u:p@db.example.com/db",
      "postgres://u:p@10.42.0.1/db",
      "postgres://u:p@203.0.113.7:5432/db",
      "postgres://u:p@[2001:db8::1]/db",
      "postgres://u:p@localhost.example.com/db",
    ]) {
      expect(loopbackAnswer(text)).toEqual([text, "accepted"]);
    }
  });

  test("prepare creates the schemas and checks the role", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    let role: TempRole | null = null;
    try {
      role = await TempRole.create();
      if (role === null) throw new Error("OMZ_TEST_DATABASE_URL went away");
      const owner = Dsn.parse(db.url);
      const detail = await prepare(owner);
      expect(detail).toStartWith("PostgreSQL ");
      expect(detail).toContain(`database ${db.name}`);
      expect(detail).not.toContain("warning");
      const check = postgres(owner.url, { max: 1, onnotice: () => {} });
      const schemas = await check.unsafe(
        "SELECT nspname::text FROM pg_namespace WHERE nspname IN ('omz','keycloak','vault','zulip') ORDER BY 1",
      );
      await check.end();
      expect(schemas.map((row) => row["nspname"])).toEqual(["keycloak", "omz", "vault", "zulip"]);
      expect(await prepare(owner)).toBe(detail);

      // A role of its own, which may connect but not create schemas in the database.
      const guest = Dsn.parse(role.url(db.name));
      const refused = await failure(() => prepare(guest));
      expect(refused.variant).toMatchObject({ kind: "DatabaseCheck", code: "database_no_create" });

      // With CREATE on the database but neither CREATEROLE nor CREATEDB, setup goes on and the detail warns.
      const grant = postgres(owner.url, { max: 1, onnotice: () => {} });
      await grant.unsafe(`GRANT CREATE ON DATABASE "${db.name}" TO "${role.name}"`);
      await grant.end();
      const warned = await prepare(guest);
      expect(warned.endsWith(`; ${privilegesWarning(role.name, false)}`)).toBe(true);
    } finally {
      try {
        await db.drop();
      } finally {
        await role?.drop();
      }
    }
  });

  // A reinstall that gives setup the database of a finished server must not take that server over.
  test("prepare refuses a database that finished setup", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const app = testState([]);
    try {
      const dsn = Dsn.parse(db.url);
      await prepare(dsn);
      await app.attachDb(await db.connect());
      await settings.set(app.db().sql, SETUP_COMPLETE, false);
      expect(await prepare(dsn)).toStartWith("PostgreSQL ");
      await settings.set(app.db().sql, SETUP_COMPLETE, true);
      const refused = await prepare(dsn).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OmzError);
      const body = (refused as OmzError).body().error;
      expect([(refused as OmzError).status(), (refused as OmzError).kind, body.code, Object.keys(body.fields ?? {})]).toEqual([
        400,
        "invalid",
        "database_in_use",
        ["url"],
      ]);
    } finally {
      await app.dbIfAttached()?.close(0);
      await db.drop();
    }
  }, 30_000);

  test("a database that is not utf8 is refused", async () => {
    const db = await TempDb.create({ template: "template0", encoding: "SQL_ASCII", lcCollate: "C", lcCtype: "C" });
    if (db === null) return;
    let refused: SetupError | undefined;
    try {
      refused = await failure(() => prepare(Dsn.parse(db.url)));
    } finally {
      await db.drop();
    }
    expect(refused?.variant.kind).toBe("DatabaseCheck");
    if (refused?.variant.kind === "DatabaseCheck") {
      expect(refused.variant.code).toBe("database_not_utf8");
      expect(refused.variant.message).toContain("SQL_ASCII");
    }
  });

  test("unreachable servers fail fast", async () => {
    const dsn = Dsn.parse("postgres://u:p@127.0.0.1:1/omz");
    const error = await failure(() => prepare(dsn));
    expect(error.kind).toBe("DatabaseConnect");
    const source = error.variant.kind === "DatabaseConnect" ? error.variant.source : undefined;
    expect((source as { code?: unknown } | undefined)?.code).toBe("ECONNREFUSED");
    expect(error.chain()).toBe(`cannot connect to the database: ${(source as Error).message}`);
  });
  test("an aborted prepare drops the pending connect attempt and its socket", async () => {
    // TEST-NET-1 drops the connection attempt, so it waits on the TCP handshake.
    const dsn = Dsn.parse("postgres://u:p@192.0.2.1:5432/omz");
    const client = new AbortController();
    let aborted = 0;
    const work = rejection(prepare(dsn, client.signal), () => aborted);
    await until(() => ownSocketsTo("192.0.2.1", 5432) > 0, 2000, "the connect attempt");
    aborted = Date.now();
    client.abort();
    const { reason, after } = await work;
    expect(reason).toBe(client.signal.reason);
    expect(after).toBeLessThan(1000);
    expect(ownSocketsTo("192.0.2.1", 5432)).toBe(0);
  });

  test("an aborted prepare closes a connection mid-handshake", async () => {
    // A server that accepts the connection and never answers the startup.
    const accepted: Socket[] = [];
    let closedAt: number | undefined;
    const server = createServer((socket) => {
      accepted.push(socket);
      // Read and discard incoming data so the server sees the end of the stream.
      socket.resume();
      socket.on("error", () => {});
      socket.on("close", () => {
        closedAt ??= Date.now();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new AbortController();
      let aborted = 0;
      const work = rejection(prepare(Dsn.parse(`postgres://u:p@127.0.0.1:${port}/omz`), client.signal), () => aborted);
      await until(() => accepted.length > 0, 2000, "the connection");
      aborted = Date.now();
      client.abort();
      const { reason, after } = await work;
      expect(reason).toBe(client.signal.reason);
      expect(after).toBeLessThan(1000);
      await until(() => closedAt !== undefined, 1000, "the server to see the connection close");
      expect((closedAt ?? 0) - aborted).toBeLessThan(1000);
      expect(ownSocketsTo("127.0.0.1", port)).toBe(0);
      // No reconnect follows the dropped attempt.
      await Bun.sleep(100);
      expect(accepted.length).toBe(1);
    } finally {
      for (const socket of accepted) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("an aborted prepare cancels its query and leaves no connection", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    const database = db.name;
    // Watches the database's sessions from the test server's own database.
    const sql = postgres(process.env["OMZ_TEST_DATABASE_URL"] ?? "", {
      max: 1,
      onnotice: () => {},
      connect_timeout: 10,
    });
    let holder: postgres.Sql | undefined;
    let release: (() => void) | undefined;
    let holding: Promise<unknown> | undefined;
    try {
      // An open transaction that creates the omz schema makes prepare's CREATE SCHEMA wait for it.
      holder = postgres(db.url, { max: 1, onnotice: () => {} });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holderPid = 0;
      const { promise: begun, resolve: started } = Promise.withResolvers<void>();
      holding = holder
        .begin(async (tx) => {
          const [row] = await tx.unsafe("SELECT pg_backend_pid() AS pid");
          holderPid = Number(row?.["pid"]);
          await tx.unsafe("CREATE SCHEMA omz");
          started();
          await held;
          throw new Error("rollback");
        })
        .catch(() => {});
      await begun;
      const others = async () => {
        const [row] = await sql.unsafe(
          // Client sessions only: an autovacuum worker that visits the database is no connection.
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2 " +
            "AND backend_type = 'client backend'",
          [database, holderPid],
        );
        return Number(row?.["n"]);
      };
      const waiting = async () => {
        const [row] = await sql.unsafe(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2 " +
            "AND query LIKE 'CREATE SCHEMA IF NOT EXISTS omz%' AND wait_event_type = 'Lock'",
          [database, holderPid],
        );
        return Number(row?.["n"]) === 1;
      };

      const client = new AbortController();
      let aborted = 0;
      const work = rejection(prepare(Dsn.parse(db.url), client.signal), () => aborted);
      await until(waiting, 5000, "prepare to wait on the schema lock");
      aborted = Date.now();
      client.abort();
      const { reason, after } = await work;
      expect(reason).toBe(client.signal.reason);
      expect(after).toBeLessThan(1000);
      // PostgreSQL detects the closed client only when it next talks to it, matching Rust's dropped connection behavior.
      // Releasing the lock lets the dropped connection's backend end.
      release?.();
      await holding;
      await until(async () => (await others()) === 0, 5000, "the dropped backend to end");
    } finally {
      release?.();
      await holding;
      await holder?.end({ timeout: 5 });
      try {
        await db.drop();
      } finally {
        await sql.end();
      }
    }
  });

  test("an aborted signal stops prepare before it connects", async () => {
    const client = new AbortController();
    client.abort();
    const { reason } = await rejection(prepare(Dsn.parse("postgres://u:p@192.0.2.1:5432/omz"), client.signal), () => 0);
    expect(reason).toBe(client.signal.reason);
    expect(ownSocketsTo("192.0.2.1", 5432)).toBe(0);
  });
});
