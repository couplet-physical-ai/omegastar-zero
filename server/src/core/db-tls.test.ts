import { afterAll, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { createServer, isIP, connect as netConnect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, rootCertificates } from "node:tls";

import postgres from "postgres";

import { clientOptions } from "./db.ts";
import { parsePgUrl, type PgConnectOptions } from "./pgurl.ts";

const PKI = join(import.meta.dir, "testdata", "pgtls");
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

type Sql = postgres.Sql<Record<string, never>>;

/// Parsed options for a server on `host:port`, as `parsePgUrl` gives them.
function pgOptions(over: Partial<PgConnectOptions> = {}): PgConnectOptions {
  return {
    host: "127.0.0.1",
    port: 5432,
    username: "u",
    password: "p",
    database: "d",
    sslMode: "prefer",
    statementCacheCapacity: 100,
    extraFloatDigits: "2",
    ...over,
  };
}

/// A pool of one connection over [`clientOptions`].
function client(options: PgConnectOptions, signal?: AbortSignal): Sql {
  return postgres({ ...clientOptions(options, signal), max: 1, connect_timeout: 10 }) as unknown as Sql;
}

/// What `work` settled with: `ok`, or the error.
async function outcome(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return "ok";
  } catch (error) {
    return error;
  }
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

/// Waits up to `ms` for `ready`.
async function until(ready: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/// A server on 127.0.0.1 that hands every connection to `handle` and records when each closes.
async function fakeServer(handle: (socket: Socket) => void): Promise<{
  server: Server;
  port: number;
  accepted: Socket[];
  closed: number[];
  stop: () => Promise<void>;
}> {
  const accepted: Socket[] = [];
  const closed: number[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    socket.on("close", () => closed.push(Date.now()));
    handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const stop = async () => {
    for (const socket of accepted) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return { server, port, accepted, closed, stop };
}

/// The bytes a client sends after the server answered its `SSLRequest` with `answer` (or right away, without one).
async function afterSslRequest(sslMode: PgConnectOptions["sslMode"], answer: string): Promise<Buffer> {
  const { promise, resolve } = Promise.withResolvers<Buffer>();
  const fake = await fakeServer((socket) => {
    let seen = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      if (!answered && seen.subarray(0, 8).equals(SSL_REQUEST)) {
        answered = true;
        seen = seen.subarray(8);
        socket.write(answer);
      }
      if (seen.length > 0) {
        resolve(seen);
        socket.destroy();
      }
    });
  });
  const sql = client(pgOptions({ port: fake.port, sslMode }));
  // The server drops each connection it judged; the pool would reconnect until it ends.
  const query = outcome(sql`SELECT 1`);
  try {
    return await promise;
  } finally {
    await sql.end({ timeout: 0 });
    await query;
    await fake.stop();
  }
}

/// The `ssl` option [`clientOptions`] gives postgres.js.
function ssl(over: Partial<PgConnectOptions>): unknown {
  return (clientOptions(pgOptions(over)) as { ssl: unknown }).ssl;
}

/// Starts a query on `options`, waits for `connecting`, aborts and ends the pool as setup does, and returns how long
/// the query took to reject after the abort.
async function abortWhile(options: PgConnectOptions, connecting: () => boolean): Promise<number> {
  const dropped = new AbortController();
  const sql = client(options, dropped.signal);
  const query = outcome(sql`SELECT 1`);
  await until(connecting, 3000, "the connect attempt");
  const aborted = Date.now();
  dropped.abort();
  await sql.end({ timeout: 0 });
  expect(await query).toBeInstanceOf(Error);
  return Date.now() - aborted;
}

describe("clientOptions: sslmode → postgres.js ssl", () => {
  test("disable and allow never ask for TLS; prefer and require are postgres.js's own modes", () => {
    expect(ssl({ sslMode: "disable" })).toBe(false);
    expect(ssl({ sslMode: "allow" })).toBe(false);
    expect(ssl({ sslMode: "prefer" })).toBe("prefer");
    expect(ssl({ sslMode: "require" })).toBe("require");
    // sqlx never read the root certificate for these modes, so a missing file is no error.
    const root = { kind: "file", path: "/nonexistent/root.pem" } as const;
    expect(ssl({ sslMode: "require", sslRootCert: root })).toBe("require");
  });

  test("verify-ca trusts the bundled roots and sslrootcert, not the name; verify-full checks the host", () => {
    const pem = readFileSync(join(PKI, "client.pem"), "utf8");
    const sslRootCert = { kind: "inline", pem } as const;
    for (const sslMode of ["verify-ca", "verify-full"] as const) {
      const value = ssl({ sslMode, host: "db.example", hostaddr: "127.0.0.1", sslRootCert }) as {
        ca: string[];
        rejectUnauthorized: boolean;
        checkServerIdentity: (host: string, cert: unknown) => Error | undefined;
      };
      expect(value.ca).toEqual([...rootCertificates, pem]);
      expect(value.rejectUnauthorized).toBe(true);
      // The dialed address is not the name that is checked.
      const check = value.checkServerIdentity("127.0.0.1", { subject: {}, subjectaltname: "DNS:db.example" });
      const wrong = value.checkServerIdentity("127.0.0.1", { subject: {}, subjectaltname: "DNS:other.example" });
      expect(check).toBeUndefined();
      if (sslMode === "verify-ca") expect(wrong).toBeUndefined();
      else expect(wrong).toBeInstanceOf(Error);
    }
  });

  test("a client certificate goes with every TLS mode; with prefer, TLS is then required", () => {
    const cert = { kind: "file", path: join(PKI, "client.pem") } as const;
    const key = { kind: "file", path: join(PKI, "client.key") } as const;
    for (const sslMode of ["prefer", "require", "verify-ca"] as const) {
      const value = ssl({ sslMode, sslClientCert: cert, sslClientKey: key }) as Record<string, unknown>;
      expect(value["cert"]).toBe(readFileSync(cert.path, "utf8"));
      expect(value["key"]).toBe(readFileSync(key.path, "utf8"));
      expect(value["rejectUnauthorized"]).toBe(sslMode === "verify-ca");
    }
    expect(ssl({ sslMode: "disable", sslClientCert: cert, sslClientKey: key })).toBe(false);
    // A Unix socket never offers TLS: prefer goes on in plain text there, as sqlx did; require still asks.
    const unix = { socket: "/run/postgresql", sslClientCert: cert, sslClientKey: key };
    expect(ssl({ ...unix, sslMode: "prefer" })).toBe(false);
    expect(typeof ssl({ ...unix, sslMode: "require" })).toBe("object");
  });

  test("a certificate without its key, or the reverse, is refused as sqlx refused it", () => {
    const cert = { kind: "file", path: join(PKI, "client.pem") } as const;
    const key = { kind: "file", path: join(PKI, "client.key") } as const;
    expect(() => ssl({ sslMode: "require", sslClientCert: cert })).toThrow("user auth key and certs must be given together");
    expect(() => ssl({ sslMode: "prefer", sslClientKey: key })).toThrow("user auth key and certs must be given together");
  });

  test("a certificate or key that cannot be read or used fails when the options are made", () => {
    expect(() => ssl({ sslMode: "verify-ca", sslRootCert: { kind: "file", path: "/nonexistent/root.pem" } })).toThrow(
      /ENOENT/,
    );
    // Inside postgres.js's handshake these would escape as unhandled errors.
    expect(() => ssl({ sslMode: "verify-full", sslRootCert: { kind: "inline", pem: "not a certificate" } })).toThrow();
    const key = { kind: "inline", pem: readFileSync(join(PKI, "client.key"), "utf8") } as const;
    expect(() => ssl({ sslMode: "require", sslClientCert: key, sslClientKey: key })).toThrow();
  });

  test("the startup sends no default application_name and always uses SSLRequest", () => {
    const options = clientOptions(pgOptions()) as { connection: Record<string, string>; sslnegotiation: unknown };
    expect(options.connection["application_name"]).toBe("");
    expect(options.sslnegotiation).toBeNull();
    const named = clientOptions(pgOptions({ applicationName: "x" })) as { connection: Record<string, string> };
    expect(named.connection["application_name"]).toBe("x");
  });
});

describe("clientOptions: the SSLRequest exchange (postgres.js)", () => {
  test("prefer goes on in plain text when the server answers N", async () => {
    const sent = await afterSslRequest("prefer", "N");
    // A StartupMessage: length, protocol 3.0, then `user\0u\0`.
    expect(sent.readUInt32BE(4)).toBe(0x30000);
    expect(sent.includes(Buffer.from("user\0u\0"))).toBe(true);
  });

  test("require and verify-full never fall back to plain text", async () => {
    for (const sslMode of ["require", "verify-full"] as const) {
      const sent = await afterSslRequest(sslMode, "N");
      // A TLS record (the ClientHello), never the startup with the user's name.
      expect(sent[0]).toBe(0x16);
      expect(sent.includes(Buffer.from("user\0u\0"))).toBe(false);
    }
  });

  test("prefer and require start TLS when the server answers S", async () => {
    for (const sslMode of ["prefer", "require"] as const) {
      expect((await afterSslRequest(sslMode, "S"))[0]).toBe(0x16);
    }
  });

  test("disable and allow send the startup without an SSLRequest", async () => {
    for (const sslMode of ["disable", "allow"] as const) {
      const sent = await afterSslRequest(sslMode, "S");
      expect(sent.readUInt32BE(4)).toBe(0x30000);
    }
  });
});

describe("clientOptions: an aborted signal drops the connection at every stage", () => {
  test("a TCP handshake that never ends", async () => {
    // TEST-NET-1 drops the connection attempt, so it waits on the TCP handshake.
    const options = pgOptions({ host: "192.0.2.1" });
    const after = await abortWhile(options, () => ownSocketsTo("192.0.2.1", 5432) > 0);
    expect(after).toBeLessThan(1000);
    expect(ownSocketsTo("192.0.2.1", 5432)).toBe(0);
  });

  for (const [stage, sslMode, answer] of [
    ["a server that never answers the SSLRequest", "prefer", undefined],
    ["a TLS handshake that never ends", "require", "S"],
    ["a TLS handshake that never ends (verify-full)", "verify-full", "S"],
    ["a startup that is never answered", "disable", undefined],
  ] as const) {
    test(stage, async () => {
      const fake = await fakeServer((socket) => {
        socket.once("data", () => {
          if (answer !== undefined) socket.write(answer);
          socket.resume();
        });
      });
      try {
        const options = pgOptions({ port: fake.port, sslMode });
        const after = await abortWhile(options, () => fake.accepted.length > 0);
        expect(after).toBeLessThan(1000);
        await until(() => fake.closed.length > 0, 1000, "the server to see the connection close");
        expect(ownSocketsTo("127.0.0.1", fake.port)).toBe(0);
        // No reconnect follows.
        await Bun.sleep(100);
        expect(fake.accepted.length).toBe(1);
      } finally {
        await fake.stop();
      }
    });
  }

  test("a signal aborted before the connect opens no socket", async () => {
    const dropped = new AbortController();
    dropped.abort();
    const sql = client(pgOptions({ host: "192.0.2.1" }), dropped.signal);
    expect(await outcome(sql`SELECT 1`)).toBe(dropped.signal.reason);
    await sql.end({ timeout: 0 });
    expect(ownSocketsTo("192.0.2.1", 5432)).toBe(0);
  });
});

// The TLS outcome against a real PostgreSQL that offers TLS, row by row equal to sqlx 0.9.1 (`tlsoracle`).

/// The test server needs TCP with TLS enabled and a self-signed certificate.
/// Its DNS name must not cover the dialed address. A returned string explains why the test skips.
async function tlsServer(): Promise<{ base: URL; address: string; name: string; root: string } | string> {
  const text = process.env["OMZ_TEST_DATABASE_URL"];
  if (text === undefined || text === "") return "OMZ_TEST_DATABASE_URL is not set";
  const base = new URL(text);
  const host = base.hostname.replace(/^\[(.*)\]$/, "$1");
  if (host === "" || host.startsWith("%2F") || base.searchParams.has("host")) return "the test server is not on TCP";
  const address = isIP(host) === 0 ? (await lookup(host)).address : host;
  const port = Number(base.port || 5432);
  const raw = netConnect({ host: address, port });
  try {
    await new Promise((resolve, reject) => raw.once("connect", resolve).once("error", reject));
    raw.write(SSL_REQUEST);
    const answer = await new Promise<Buffer>((resolve, reject) => raw.once("data", resolve).once("error", reject));
    if (answer[0] !== 0x53) return "the test server does not offer TLS (ssl = off)";
    raw.removeAllListeners();
    const secure = tlsConnect({ socket: raw, rejectUnauthorized: false });
    await new Promise((resolve, reject) => secure.once("secureConnect", resolve).once("error", reject));
    const cert = new X509Certificate(secure.getPeerCertificate().raw);
    secure.destroy();
    if (!cert.checkIssued(cert) || !cert.verify(cert.publicKey)) return "the server certificate is not self-signed";
    const name = /DNS:([^,\s]+)/.exec(cert.subjectAltName ?? "")?.[1];
    if (name === undefined) return "the server certificate names no DNS host";
    if (cert.checkIP(address) !== undefined || cert.checkHost(host) !== undefined) {
      return "the server certificate covers the test URL's host";
    }
    const dir = mkdtempSync(join(tmpdir(), "omz-pgtls-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, "root.pem");
    writeFileSync(root, cert.toString());
    return { base, address, name, root };
  } catch (error) {
    return `the test server cannot be reached: ${String(error)}`;
  } finally {
    raw.destroy();
  }
}

type Expected = "tls" | "plain" | "fails";

const server = await tlsServer();
if (typeof server === "string") {
  // Runs when OMZ_TEST_DATABASE_URL names a TCP server with TLS on and a self-signed certificate (see tlsServer).
  test("TLS proof against PostgreSQL", () => {
    process.stderr.write(`skipped: TLS proof against PostgreSQL: ${server}\n`);
  });
} else {
  /// sqlx 0.9.1's outcome for each URL (rows 1–13 as `tls-proof.md`, row 11 dialed through `hostaddr`).
  const rows: [string, Record<string, string>, Expected, string?][] = [
    ["(none)", {}, "tls"],
    ["disable", { sslmode: "disable" }, "plain"],
    ["allow", { sslmode: "allow" }, "plain"],
    ["prefer", { sslmode: "prefer" }, "tls"],
    ["require", { sslmode: "require" }, "tls"],
    ["Require (caps)", { sslmode: "Require" }, "tls"],
    ["verify-ca", { sslmode: "verify-ca" }, "fails"],
    ["verify-full", { sslmode: "verify-full" }, "fails"],
    ["verify-ca+rootcert", { sslmode: "verify-ca", sslrootcert: server.root }, "tls"],
    ["verify-full+rootcert (IP host)", { sslmode: "verify-full", sslrootcert: server.root }, "fails"],
    [
      "verify-full+rootcert, host = the certificate's name, hostaddr",
      { sslmode: "verify-full", sslrootcert: server.root, hostaddr: server.address },
      "tls",
      server.name,
    ],
    ["require+rootcert", { sslmode: "require", sslrootcert: server.root }, "tls"],
    ["bogus", { sslmode: "bogus" }, "fails"],
    [
      "verify-full+rootcert, another name, hostaddr",
      { sslmode: "verify-full", sslrootcert: server.root, hostaddr: server.address },
      "fails",
      "wrong.invalid",
    ],
    [
      "verify-ca+rootcert, another name, hostaddr",
      { sslmode: "verify-ca", sslrootcert: server.root, hostaddr: server.address },
      "tls",
      "wrong.invalid",
    ],
    ["require, another name, hostaddr", { sslmode: "require", hostaddr: server.address }, "tls", "wrong.invalid"],
    ["verify-ca+rootcert missing", { sslmode: "verify-ca", sslrootcert: "/nonexistent/root.pem" }, "fails"],
    ["require+rootcert missing", { sslmode: "require", sslrootcert: "/nonexistent/root.pem" }, "tls"],
    [
      "require+client certificate",
      { sslmode: "require", sslcert: join(PKI, "client.pem"), sslkey: join(PKI, "client.key") },
      "tls",
    ],
  ];

  describe("TLS outcome equals sqlx 0.9.1 against PostgreSQL", () => {
    for (const [label, query, expected, host] of rows) {
      test(label, async () => {
        const url = new URL(server.base);
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        if (host !== undefined) url.hostname = host;
        let sql: Sql | undefined;
        let got: Expected;
        let app: unknown;
        try {
          sql = client(parsePgUrl(url.href));
          const [row] = await sql`SELECT current_setting('application_name') AS app,
            coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls`;
          got = row?.["tls"] === true ? "tls" : "plain";
          app = row?.["app"];
        } catch {
          got = "fails";
        } finally {
          await sql?.end({ timeout: 1 });
        }
        expect(got).toBe(expected);
        // sqlx sent no application_name.
        if (got !== "fails") expect(app).toBe("");
      });
    }
  });
}
