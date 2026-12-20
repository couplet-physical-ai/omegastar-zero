import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type DetailedPeerCertificate } from "node:tls";

import { connection, pgStore } from "../src/store";

const base = process.env.OMZ_TEST_DATABASE_URL;
// A release gate (OMZ_GATE=1) may not skip for a missing database: there the test runs and fails instead.
const gate = process.env.OMZ_GATE === "1";

/** The root certificate the server at `url` sends, in PEM; null when it offers no TLS or sends no root. */
async function serverRoot(url: URL): Promise<string | null> {
  if (url.hostname === "") return null;
  const raw = netConnect({ host: url.hostname, port: Number(url.port || 5432) });
  try {
    await once(raw, "connect");
    // PostgreSQL's SSLRequest; the server answers S when it offers TLS.
    raw.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]));
    const [answer] = (await once(raw, "data")) as [Buffer];
    if (answer[0] !== 0x53) return null;
    const secure = tlsConnect({ socket: raw, rejectUnauthorized: false });
    await once(secure, "secureConnect");
    let peer: DetailedPeerCertificate = secure.getPeerCertificate(true);
    while (peer.issuerCertificate && peer.issuerCertificate.raw && !peer.issuerCertificate.raw.equals(peer.raw)) {
      peer = peer.issuerCertificate;
    }
    secure.destroy();
    const root = new X509Certificate(peer.raw);
    return root.checkIssued(root) ? root.toString() : null;
  } finally {
    raw.destroy();
  }
}

describe("connection", () => {
  test("a URL without a root certificate is used as it is", async () => {
    const url = "postgres://hello:pw@db.example.com:5432/omz?sslmode=require&options=-c+search_path%3Dhello";
    expect(await connection(url, "PEM")).toEqual({ url });
  });

  test("the root certificate goes to tls.ca: DATABASE_CA in a pod, else the file the URL names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hello-ca-"));
    try {
      const file = join(dir, "database-ca.pem");
      writeFileSync(file, "FROM FILE");
      const plain = "postgres://hello:pw@db.example.com:5432/omz?sslmode=verify-full";
      const url = `${plain}&sslrootcert=${encodeURIComponent(file)}`;
      expect(await connection(url, "FROM ENV")).toEqual({ url: plain, tls: { ca: "FROM ENV" } });
      expect(await connection(url)).toEqual({ url: plain, tls: { ca: "FROM FILE" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!base && !gate)("pgStore against PostgreSQL", () => {
  // Every schema a test makes, dropped again after the file even when a test timed out before its own cleanup.
  const made: string[] = [];
  afterAll(async () => {
    if (!base || made.length === 0) return;
    const admin = new SQL(base);
    try {
      for (const schema of made) await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.close();
    }
  });

  test("has a database to run against", () => {
    expect(base, "OMZ_TEST_DATABASE_URL is required when OMZ_GATE=1").toBeTruthy();
  });

  test("makes its table in its schema and keeps greetings newest first", async () => {
    const admin = new SQL(base as string);
    const schema = `hello_${crypto.randomUUID().slice(0, 8)}`;
    made.push(schema);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    try {
      const store = await pgStore(base as string, schema);
      const ada = crypto.randomUUID();
      const mara = crypto.randomUUID();
      const first = await store.add({ from_id: ada, from_name: "Ada", to_id: mara, to_name: "Mara", message: "one" });
      expect(first).toMatchObject({ from_id: ada, to_name: "Mara", message: "one" });
      expect(first.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      await store.add({ from_id: mara, from_name: "Mara", to_id: mara, to_name: "Mara", message: "two" });
      expect((await store.list(ada, 10)).map((g) => g.message)).toEqual(["one"]);
      expect((await store.list(null, 10)).map((g) => g.message)).toEqual(["two", "one"]);
      expect((await store.list(null, 1)).map((g) => g.message)).toEqual(["two"]);
      await (await pgStore(base as string, schema)).close();
      await store.close();
    } finally {
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  });

  test("orders greetings in one millisecond by their full time, and writes the time in UTC", async () => {
    const admin = new SQL(base as string);
    const schema = `hello_${crypto.randomUUID().slice(0, 8)}`;
    made.push(schema);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    try {
      const store = await pgStore(base as string, schema);
      const ada = crypto.randomUUID();
      // The older greeting goes in first, so a sort on the millisecond text alone would keep it first.
      for (const [message, at] of [
        ["older", "2026-01-02 03:04:05.678100+00"],
        ["newer", "2026-01-02 03:04:05.678900+00"],
      ]) {
        await admin.unsafe(
          `INSERT INTO ${schema}.greetings (from_id, from_name, to_id, to_name, message, created_at) VALUES ($1, 'Ada', $1, 'Ada', $2, $3)`,
          [ada, message, at],
        );
      }
      const listed = await store.list(ada, 10);
      expect(listed.map((g) => g.message)).toEqual(["newer", "older"]);
      expect(listed[0]?.created_at).toBe("2026-01-02T03:04:05.678Z");
      await store.close();
    } finally {
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  });

  test("writes the time in UTC when the connection's time zone is another", async () => {
    const admin = new SQL(base as string);
    const schema = `hello_${crypto.randomUUID().slice(0, 8)}`;
    made.push(schema);
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    // Bun's SQL sends the URL's other parameters when it connects, so every connection of the store's pool
    // starts with SET TIME ZONE 'America/New_York'.
    const away = new URL(base as string);
    away.searchParams.set("options", "-c TimeZone=America/New_York");
    const probe = new SQL(away.href);
    try {
      expect((await probe.unsafe("SHOW TimeZone"))[0]).toEqual({ TimeZone: "America/New_York" });
      const store = await pgStore(away.href, schema);
      const ada = crypto.randomUUID();
      const saved = await store.add({ from_id: ada, from_name: "Ada", to_id: ada, to_name: "Ada", message: "hello" });
      const [stored] = await admin.unsafe(
        `SELECT floor(extract(epoch FROM created_at) * 1000)::bigint::text AS ms FROM ${schema}.greetings WHERE id = $1`,
        [saved.id],
      );
      expect(saved.created_at).toEndWith("Z");
      expect(Date.parse(saved.created_at)).toBe(Number(stored.ms));
      expect((await store.list(ada, 1))[0]?.created_at).toBe(saved.created_at);
      await store.close();
    } finally {
      await probe.close();
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  });

  // Bun's SQL would send sslrootcert to PostgreSQL, which refuses it as an unknown parameter.
  test("connects with the root certificate DATABASE_URL names", async () => {
    const url = new URL(base as string);
    const root = await serverRoot(url);
    if (root === null) {
      console.log("skipped: the test database offers no TLS with a root certificate");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "hello-ca-"));
    const admin = new SQL(base as string);
    const schema = `hello_${crypto.randomUUID().slice(0, 8)}`;
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    try {
      const file = join(dir, "database-ca.pem");
      writeFileSync(file, root);
      url.searchParams.set("sslmode", "verify-ca");
      url.searchParams.set("sslrootcert", file);
      const store = await pgStore(url.href, schema);
      const ada = crypto.randomUUID();
      await store.add({ from_id: ada, from_name: "Ada", to_id: ada, to_name: "Ada", message: "over TLS" });
      expect((await store.list(ada, 10)).map((g) => g.message)).toEqual(["over TLS"]);
      await store.close();
    } finally {
      await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a schema name that is not one", async () => {
    await expect(pgStore(base as string, "x; DROP")).rejects.toThrow("not a schema name");
  });
});
