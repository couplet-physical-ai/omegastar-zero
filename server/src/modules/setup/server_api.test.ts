import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { Hono } from "hono";

import { Actor, Config, deserializeJsonText, NIL_UUID, type OmzEnv, onError, settings } from "../../core/index.ts";
import type { TempDb } from "../../core/testing.ts";

import type { ApplyStatus } from "./domain.ts";
import type { Setup } from "./machine.ts";
// testing.ts stands in for modules not in this tree yet, so the setup modules load after it.
import { type Fixture, fixture, fixtureWithDb } from "./testing.ts";

const { GOOGLE_SETTING } = await import("./domain.ts");
const { CertificateInput, CheckInput, HostnameInput, router } = await import("./server_api.ts");
const { openapi } = await import("./openapi.ts");
const { fingerprint } = await import("./tls.ts");

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function admin(): Actor {
  return Actor.user({ id: NIL_UUID, email: "a@example.com", roles: ["admin"] });
}

function member(): Actor {
  return Actor.user({ id: NIL_UUID, email: "m@example.com", roles: [] });
}

/// The router with `actor` in the request, as the Rust test inserts it into the request extensions.
async function call(
  setup: Setup,
  method: string,
  path: string,
  actor: Actor,
  body: unknown,
  signal?: AbortSignal,
): Promise<[number, Json]> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", router(setup));
  const init: RequestInit = { method, headers: { "content-type": "application/json" } };
  if (signal !== undefined) init.signal = signal;
  if (method !== "GET" && method !== "HEAD") {
    init.body = JSON.stringify(body);
  }
  const response = await app.request(path, init);
  const text = await response.text();
  let value: Json = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}

/// The router answering `text` sent as the body as it is, with `contentType` unless it is null (fetch then sends
/// `text/plain;charset=UTF-8`).
async function raw(
  setup: Setup,
  method: string,
  path: string,
  actor: Actor,
  text: string,
  contentType: string | null = "application/json",
): Promise<[number, Json]> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", router(setup));
  const headers: Record<string, string> = contentType === null ? {} : { "content-type": contentType };
  const response = await app.request(path, { method, headers, body: text });
  const answer = await response.text();
  try {
    return [response.status, JSON.parse(answer)];
  } catch {
    return [response.status, answer];
  }
}

function code(body: Json): string {
  return typeof body?.error?.code === "string" ? body.error.code : "";
}

/// A ready server with a database, or `undefined` without `OMZ_TEST_DATABASE_URL`.
async function ready(): Promise<[Fixture, TempDb] | undefined> {
  const made = await fixtureWithDb([]);
  if (made === undefined) return undefined;
  made[0].setup.app().setMode("ready");
  return made;
}

async function done(made: [Fixture, TempDb]): Promise<void> {
  await made[0].cleanup();
  await made[1].drop();
}

async function actions(setup: Setup): Promise<[string, string, string][]> {
  const rows = await setup
    .app()
    .db()
    .sql.unsafe("SELECT action, target, actor_kind FROM omz.audit_log ORDER BY id");
  return rows.map((row) => [row["action"] as string, row["target"] as string, row["actor_kind"] as string]);
}

async function auditData(setup: Setup, action: string): Promise<Json[]> {
  const rows = await setup.app().db().sql.unsafe("SELECT data FROM omz.audit_log WHERE action = $1 ORDER BY id", [action]);
  return rows.map((row) => row["data"]);
}

async function settled(setup: Setup): Promise<ApplyStatus> {
  for (let i = 0; i < 200; i += 1) {
    const status = setup.apply().state().status;
    if (status !== "running") return status;
    await Bun.sleep(25);
  }
  return setup.apply().state().status;
}

// A minimal X.509 writer for the test certificates (rcgen in Rust): ECDSA P-256, self-signed,
// CN "rcgen self signed cert", the names as DNS subject alternative names.

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function oid(text: string): Buffer {
  const [first = 0, second = 0, ...rest] = text.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function time(year: number): Buffer {
  return year < 2050
    ? der(0x17, Buffer.from(`${String(year % 100).padStart(2, "0")}0101000000Z`))
    : der(0x18, Buffer.from(`${year}0101000000Z`));
}

function pemPair(names: string[], year: number): [string, string] {
  const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256 = der(0x30, oid("1.2.840.10045.4.3.2"));
  const name = der(0x30, der(0x31, der(0x30, oid("2.5.4.3"), der(0x0c, Buffer.from("rcgen self signed cert")))));
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  const san = der(0x30, ...names.map((dns) => der(0x82, Buffer.from(dns))));
  const extensions = der(0xa3, der(0x30, der(0x30, oid("2.5.29.17"), der(0x04, san))));
  const spki = key.publicKey.export({ type: "spki", format: "der" });
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ecdsaSha256,
    name,
    der(0x30, time(2020), time(year)),
    name,
    spki,
    extensions,
  );
  const signature = sign("sha256", tbs, key.privateKey);
  const cert = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature));
  const lines = cert.toString("base64").match(/.{1,64}/g) ?? [];
  const pem = `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
  return [pem, key.privateKey.export({ type: "pkcs8", format: "pem" }).toString()];
}

describe("server api", () => {
  test("only admins and root may call and changes wait for setup", async () => {
    const fx = fixture([]);
    try {
      const path = "/api/v1/server/domain";
      let [status] = await call(fx.setup, "GET", path, Actor.anonymous(), null);
      expect(status).toBe(401);
      [status] = await call(fx.setup, "GET", path, member(), null);
      expect(status).toBe(403);
      [status] = await call(fx.setup, "GET", path, Actor.setup(), null);
      expect(status).toBe(403);
      let body: Json;
      [status, body] = await call(fx.setup, "GET", path, Actor.localRoot(), null);
      expect(status).toBe(200);
      expect(body.status).toBe("none");
      expect(body.domain).toBeNull();
      expect(body.certificate.source).toBe("self_signed");
      expect(body.public_ip).toBe("203.0.113.7");
      expect(body.fingerprint).toBe(fx.setup.tls().fingerprint());
      expect(body.google.redirect_uri).toBeNull();
      expect(body.apply.status).toBe("idle");
      // Every `Option` of DomainView is written, null when none (no skip_serializing_if), in the struct's order.
      expect(Object.keys(body)).toEqual([
        "domain",
        "status",
        "certificate",
        "fingerprint",
        "public_ip",
        "public_url",
        "error",
        "google",
        "custom_certificate",
        "apply",
        "hostnames",
        "services",
      ]);
      expect(body.error).toBeNull();
      expect(body.custom_certificate).toBeNull();
      expect(Object.keys(body.google)).toEqual(["enabled", "redirect_uri"]);
      expect(Object.keys(body.certificate)).toEqual(["source", "names", "issuer", "not_after"]);
      expect(Object.keys(body.apply)).toEqual(["status", "detail"]);
      const input = { domain: "work.example.com", skip_checks: true };
      [status, body] = await call(fx.setup, "PUT", path, admin(), input);
      expect(status).toBe(409);
      expect(code(body)).toBe("setup_incomplete");
      [status] = await call(fx.setup, "DELETE", path, member(), null);
      expect(status).toBe(403);
    } finally {
      await fx.cleanup();
    }
  });

  // Axum's `Json<T>` rejects bodies with missing, unknown, null, or wrongly typed fields.
  // It also rejects out-of-range `u16` values and floats or strings where integers are expected.
  // These failures return 422 `invalid_body`; rejection text follows the library.
  test("request bodies are refused as serde refuses them", async () => {
    const fx = fixture([]);
    try {
      const cases: [string, string, string][] = [
        // CheckInput
        ["POST", "/api/v1/server/domain/check", "{}"],
        ["POST", "/api/v1/server/domain/check", '{"domain":"a.b","x":1}'],
        ["POST", "/api/v1/server/domain/check", '{"domain":"a.b","meetings":"yes"}'],
        ["POST", "/api/v1/server/domain/check", '{"domain":null}'],
        // DomainInput: `skip_checks` is `#[serde(default)] bool`, so absent is fine and null is not.
        ["PUT", "/api/v1/server/domain", '{"domain":"x","skip_checks":null}'],
        ["PUT", "/api/v1/server/domain", '{"domain":"x","skip":true}'],
        // CertificateInput
        ["PUT", "/api/v1/server/certificate", '{"cert_pem":"x"}'],
        // GoogleInput
        ["PUT", "/api/v1/server/sso/google", '{"client_id":1,"client_secret":"s"}'],
        // HostnameInput: `port` is `Option<u16>`.
        ["PUT", "/api/v1/server/hostnames/erp", '{"prefix":"erp","upstream":"10.0.0.5:8080","port":70000}'],
        ["PUT", "/api/v1/server/hostnames/erp", '{"prefix":"erp","upstream":"10.0.0.5:8080","port":-1}'],
        ["PUT", "/api/v1/server/hostnames/erp", '{"prefix":"erp","upstream":"10.0.0.5:8080","port":7446.0}'],
        ["PUT", "/api/v1/server/hostnames/erp", '{"prefix":"erp","upstream":"10.0.0.5:8080","port":"7446"}'],
        ["PUT", "/api/v1/server/hostnames/erp", '{"prefix":"erp"}'],
      ];
      for (const [method, path, text] of cases) {
        const [status, body] = await raw(fx.setup, method, path, admin(), text);
        expect([text, status, code(body)]).toEqual([text, 422, "invalid_body"]);
      }
    } finally {
      await fx.cleanup();
    }
  });

  // Axum runs extractors in argument order: State, Actor, Path, then Json. The `Actor` extractor never rejects.
  // Body errors precede handler checks for admin permission (403/401) and setup state (409).
  test("body errors come before the admin and setup checks", async () => {
    const fx = fixture([]);
    try {
      const check = "/api/v1/server/domain/check";
      for (const actor of [member(), Actor.anonymous(), Actor.setup()]) {
        const [status, body] = await raw(fx.setup, "POST", check, actor, "{}");
        expect([status, code(body)]).toEqual([422, "invalid_body"]);
      }
      let [status, body] = await raw(fx.setup, "POST", check, member(), '{"domain":"a.b"}', null);
      expect([status, code(body)]).toEqual([415, "unsupported_media_type"]);
      [status, body] = await raw(fx.setup, "POST", check, member(), '{"domain":"a.b"}');
      expect(status).toBe(403);
      [status, body] = await raw(fx.setup, "POST", check, Actor.anonymous(), '{"domain":"a.b"}');
      expect(status).toBe(401);
      // Setup is not complete in this fixture: an admin's bad body is still 422, a good one 409.
      [status, body] = await raw(fx.setup, "PUT", "/api/v1/server/domain", admin(), "{}");
      expect([status, code(body)]).toEqual([422, "invalid_body"]);
      [status, body] = await raw(fx.setup, "PUT", "/api/v1/server/hostnames/erp", member(), '{"prefix":"erp"}');
      expect([status, code(body)]).toEqual([422, "invalid_body"]);
      [status, body] = await raw(fx.setup, "PUT", "/api/v1/server/hostnames/erp", member(), '{"prefix":"erp","upstream":"u:1"}');
      expect(status).toBe(403);
      [status, body] = await raw(fx.setup, "PUT", "/api/v1/server/sso/google", admin(), '{"client_id":"i","client_secret":"s"}');
      expect([status, code(body)]).toEqual([409, "setup_incomplete"]);
    } finally {
      await fx.cleanup();
    }
  });

  test("the preflight refuses a domain that does not point here", async () => {
    const fx = fixture([]);
    try {
      const check = "/api/v1/server/domain/check";
      let [status, body] = await call(fx.setup, "POST", check, admin(), { domain: "nope" });
      expect([status, code(body)]).toEqual([400, "invalid_domain"]);
      expect(Object.keys(body.error.fields ?? {})).toEqual(["domain"]);
      expect(typeof body.error.fields.domain).toBe("string");
      [status, body] = await call(fx.setup, "POST", check, admin(), { domain: "w2.example.invalid" });
      expect(status).toBe(200);
      expect(body.ready).toBe(false);
      expect(body.expected_ips).toEqual(["203.0.113.7"]);
      const advice = JSON.stringify(body.advice);
      expect(advice).toContain("203-0-113-7.sslip.io");
    } finally {
      await fx.cleanup();
    }
    const made = await ready();
    if (made === undefined) return;
    const [db] = made;
    try {
      const path = "/api/v1/server/domain";
      const [status, body] = await call(db.setup, "PUT", path, admin(), { domain: "w2.example.invalid" });
      expect([status, code(body)]).toEqual([409, "domain_not_ready"]);
      expect(body.error.message as string).toContain("no DNS record");
      expect(db.setup.currentDomain()).toBeUndefined();
      expect(await actions(db.setup)).toEqual([]);
    } finally {
      await done(made);
    }
  }, 30_000);

  // A disconnected request drops the handler future. Its DNS lookup and port probe stop immediately.
  // The probe to `203.0.113.7:443` otherwise never answers. Nobody receives an answer.
  test("a domain check whose request goes away stops at once", async () => {
    const fx = fixture([]);
    try {
      const request = new AbortController();
      const started = performance.now();
      const answer = call(
        fx.setup,
        "POST",
        "/api/v1/server/domain/check",
        admin(),
        { domain: "w2.example.invalid" },
        request.signal,
      );
      setTimeout(() => request.abort(), 100);
      const [status, body] = await answer;
      expect(status).toBe(499);
      expect(body).toBeNull();
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      await fx.cleanup();
    }
  }, 30_000);

  test("setting the domain saves it serves it and is idempotent", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      const path = "/api/v1/server/domain";
      let [status, body] = await call(fx.setup, "PUT", path, admin(), { domain: "Bad Domain" });
      expect([status, code(body)]).toEqual([400, "invalid_domain"]);
      const hold = await fx.setup.apply().turn.lock();
      let input: Json = { domain: "Work.Example.com", skip_checks: true, meetings: false };
      [status, body] = await call(fx.setup, "PUT", path, admin(), input);
      expect(status).toBe(202);
      expect(body.domain).toBe("work.example.com");
      expect(body.apply.status).toBe("running");
      expect(body.google.redirect_uri).toBe("https://work.example.com/kc/realms/omz/broker/google/endpoint");
      expect(fx.setup.currentDomain()).toBe("work.example.com");
      expect(fx.setup.tls().resolver().domain()).toBe("work.example.com");
      const saved = Config.load(join(fx.dir.path(), "server.toml"));
      expect(saved.domain).toBe("work.example.com");
      input = { domain: "work.example.com" };
      [status] = await call(fx.setup, "PUT", path, Actor.localRoot(), input);
      expect(status).toBe(200);
      hold();
      // Without Keycloak, moving the services fails; the same domain again retries it.
      expect(await settled(fx.setup)).toBe("failed");
      input = { domain: "work.example.com", skip_checks: true };
      [status] = await call(fx.setup, "PUT", path, Actor.localRoot(), input);
      expect(status).toBe(202);
      expect(await actions(fx.setup)).toEqual([
        ["server.domain.set", "work.example.com", "user"],
        ["server.domain.set", "work.example.com", "local_root"],
      ]);
      await settled(fx.setup);
    } finally {
      await done(made);
    }
  }, 30_000);

  test("removing the domain waits for google and is idempotent", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      const path = "/api/v1/server/domain";
      let [status, body] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(200);
      const input = { domain: "work.example.com", skip_checks: true };
      [status] = await call(fx.setup, "PUT", path, admin(), input);
      expect(status).toBe(202);
      const sets = await auditData(fx.setup, "server.domain.set");
      // A new domain turns Meetings on.
      expect(sets[0].meetings).toBe(true);
      const pool = fx.setup.app().db().sql;
      await settings.set(pool, GOOGLE_SETTING, true);
      [status, body] = await call(fx.setup, "DELETE", path, admin(), null);
      expect([status, code(body)]).toEqual([409, "google_needs_domain"]);
      await settings.set(pool, GOOGLE_SETTING, false);
      [status, body] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(202);
      expect(body.domain).toBeNull();
      expect(body.status).toBe("none");
      expect(fx.setup.currentDomain()).toBeUndefined();
      expect(fx.setup.tls().resolver().domain()).toBeUndefined();
      const saved = Config.load(join(fx.dir.path(), "server.toml"));
      expect(saved.domain).toBeUndefined();
      expect(await settled(fx.setup)).toBe("failed");
      [status] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(202);
      expect(await settled(fx.setup)).toBe("failed");
      const audit = (await actions(fx.setup)).map((a) => a[0]);
      expect(audit).toEqual(["server.domain.set", "server.domain.remove", "server.domain.remove"]);
    } finally {
      await done(made);
    }
  }, 30_000);

  test("an uploaded certificate is checked served and removable", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      const path = "/api/v1/server/certificate";
      const junk = { cert_pem: "nope", key_pem: "nope" };
      let [status, body] = await call(fx.setup, "PUT", path, admin(), junk);
      expect([status, code(body)]).toEqual([400, "invalid_certificate"]);
      let [cert, key] = pemPair(["*.corp.example.com"], 2021);
      const old = { cert_pem: cert, key_pem: key };
      [status, body] = await call(fx.setup, "PUT", path, admin(), old);
      expect([status, code(body)]).toEqual([400, "certificate_expired"]);
      [cert, key] = pemPair(["*.corp.example.com", "corp.example.com"], 2090);
      const good = { cert_pem: cert, key_pem: key };
      [status, body] = await call(fx.setup, "PUT", path, admin(), good);
      expect(status).toBe(200);
      expect(body.custom_certificate.source).toBe("custom");
      expect(body.custom_certificate.names).toEqual(["*.corp.example.com", "corp.example.com"]);
      expect(existsSync(join(fx.dir.path(), "tls/custom-cert.pem"))).toBe(true);
      [status, body] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(200);
      expect(body.custom_certificate).toBeNull();
      expect(existsSync(join(fx.dir.path(), "tls/custom-cert.pem"))).toBe(false);
      [status] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(200);
      const audit = (await actions(fx.setup)).map((a) => [a[0], a[1]]);
      const names = "*.corp.example.com,corp.example.com";
      expect(audit).toEqual([
        ["server.certificate.set", names],
        ["server.certificate.remove", names],
      ]);
    } finally {
      await done(made);
    }
  }, 30_000);

  test("rotating the pinned certificate is for admins and changes the pin", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      const path = "/api/v1/server/certificate/pinned/rotate";
      const before = fx.setup.tls().fingerprint();
      let [status, body] = await call(fx.setup, "POST", path, member(), null);
      expect(status).toBe(403);
      expect(fx.setup.tls().fingerprint()).toBe(before);
      [status, body] = await call(fx.setup, "POST", path, admin(), null);
      expect(status).toBe(200);
      const after = fx.setup.tls().fingerprint();
      expect(after).not.toBe(before);
      expect(body.fingerprint).toBe(after);
      expect(fingerprint(fx.setup.app().config())).toBe(after);
      const audit = await auditData(fx.setup, "server.certificate.rotate_pinned");
      expect(audit.length).toBe(1);
      expect(audit[0].old_fingerprint).toBe(before);
      expect(audit[0].fingerprint).toBe(after);
      const names = ["127.0.0.1", "203.0.113.7", "localhost"];
      expect(audit[0].names).toEqual(names);
      expect(body.certificate.names).toEqual(names);
      const targets = (await actions(fx.setup)).map((a) => a[1]);
      expect(targets).toEqual([after]);
    } finally {
      await done(made);
    }
  }, 30_000);

  test("google needs a domain and a client", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      const path = "/api/v1/server/sso/google";
      let input = { client_id: "id.apps.googleusercontent.com", client_secret: "s" };
      let [status, body] = await call(fx.setup, "PUT", path, admin(), input);
      expect([status, code(body)]).toEqual([400, "domain_required"]);
      await fx.setup.changeDomain("work.example.com");
      input = { client_id: " ", client_secret: "s" };
      [status, body] = await call(fx.setup, "PUT", path, admin(), input);
      expect([status, code(body)]).toEqual([400, "invalid_google_client"]);
      expect(body.error.fields).toEqual({ client_id: "A client ID is required" });
      [status, body] = await call(fx.setup, "DELETE", path, admin(), null);
      expect(status).toBe(200);
      expect(body.google.enabled).toBe(false);
      expect(await actions(fx.setup)).toEqual([]);
    } finally {
      await done(made);
    }
  }, 30_000);

  test("service hosts are added listed and removed", async () => {
    const made = await ready();
    if (made === undefined) return;
    const [fx] = made;
    try {
      let input: Json = { prefix: "erp", upstream: "10.0.0.5:8080" };
      let [status, body] = await call(fx.setup, "PUT", "/api/v1/server/hostnames/erp", admin(), input);
      expect(status).toBe(200);
      expect(body.port).toBe(7446);
      expect(body.url).toBe("https://203.0.113.7:7446");
      expect(body.host).toBeNull();
      // HostnameView writes its `Option`s as null, in the struct's order.
      expect(Object.keys(body)).toEqual(["service", "prefix", "upstream", "port", "host", "url", "certificate"]);
      expect(body.certificate).toBeNull();
      // `port: null` is `None` for `Option<u16>`: the entry keeps its port.
      input = { prefix: "erp", upstream: "10.0.0.5:8080", port: null };
      [status, body] = await call(fx.setup, "PUT", "/api/v1/server/hostnames/erp", admin(), input);
      expect([status, body.port]).toEqual([200, 7446]);
      expect(fx.setup.hostnames().entries().length).toBe(1);
      input = { prefix: "erp", upstream: "10.0.0.6:80" };
      [status, body] = await call(fx.setup, "PUT", "/api/v1/server/hostnames/crm", admin(), input);
      expect([status, code(body)]).toEqual([409, "hostname_taken"]);
      await fx.setup.changeDomain("work.example.com");
      [status, body] = await call(fx.setup, "GET", "/api/v1/server/hostnames", admin(), null);
      expect(status).toBe(200);
      expect(body[0].host).toBe("erp.work.example.com");
      expect(body[0].certificate.status).toBe("issuing");
      // HostCert: `not_after` is null while issuing, never absent.
      expect(body[0].certificate).toEqual({ status: "issuing", not_after: null });
      const names = fx.setup.tls().resolver().acmeNames();
      expect(names).toEqual(["erp.work.example.com", "work.example.com"]);
      const [, view] = await call(fx.setup, "GET", "/api/v1/server/domain", admin(), null);
      expect(view.hostnames[0].service).toBe("erp");
      for (let i = 0; i < 2; i += 1) {
        [status] = await call(fx.setup, "DELETE", "/api/v1/server/hostnames/erp", admin(), null);
        expect(status).toBe(204);
      }
      expect(fx.setup.hostnames().entries()).toEqual([]);
      const audit = (await actions(fx.setup)).map((a) => a[0]);
      expect(audit).toEqual(["server.hostnames.set", "server.hostnames.set", "server.hostnames.remove"]);
    } finally {
      await done(made);
    }
  }, 30_000);

  // The module's OpenAPI document (utoipa's `ServerApi` in Rust).
  const SERVER_PATHS = [
    "/api/v1/server/domain",
    "/api/v1/server/domain/check",
    "/api/v1/server/certificate",
    "/api/v1/server/certificate/pinned/rotate",
    "/api/v1/server/sso/google",
    "/api/v1/server/hostnames",
    "/api/v1/server/hostnames/{service}",
  ];

  test("every operation has a stable id and the check is read only", async () => {
    const spec = openapi() as Json;
    const ids: string[] = [];
    const operations: string[] = [];
    for (const path of SERVER_PATHS) {
      const item = spec.paths[path] as Record<string, Json>;
      for (const [method, operation] of Object.entries(item)) {
        ids.push(operation.operationId as string);
        expect(typeof operation.summary === "string" && operation.summary !== "").toBe(true);
        operations.push(`${method.toUpperCase()} ${path.replace("{service}", ":service")}`);
      }
    }
    ids.sort();
    expect(ids).toEqual([
      "server.certificate.remove",
      "server.certificate.rotate_pinned",
      "server.certificate.set",
      "server.domain.check",
      "server.domain.remove",
      "server.domain.set",
      "server.domain.show",
      "server.google.remove",
      "server.google.set",
      "server.hostnames.list",
      "server.hostnames.remove",
      "server.hostnames.set",
    ]);
    const check = spec.paths["/api/v1/server/domain/check"].post;
    expect(check["x-omz-read-only"]).toBe(true);
    // Every documented operation has a route, and every route a documented operation.
    const fx = fixture([]);
    try {
      const routes = router(fx.setup).routes.map((route) => `${route.method} ${route.path}`);
      expect(routes.toSorted()).toEqual(operations.toSorted());
    } finally {
      await fx.cleanup();
    }
  });

  // OpenAPI registers these bodies with serde-compatible behavior. Missing and `null` Option fields are `None`.
  // Out-of-range `u16` values and missing required fields are refused.
  test("the documented bodies read as serde reads them", () => {
    expect(Object.keys(openapi().paths)).toContain("/api/v1/server/hostnames/{service}");
    const read = deserializeJsonText;
    expect(read('{"domain":"a.example.com"}', CheckInput)).toEqual({ domain: "a.example.com" });
    expect(read('{"domain":"a.example.com","meetings":null}', CheckInput).meetings ?? undefined).toBeUndefined();
    const host = '"prefix":"erp","upstream":"10.0.0.5:8069"';
    expect(read(`{${host}}`, HostnameInput)).toEqual({ prefix: "erp", upstream: "10.0.0.5:8069" });
    expect(read(`{${host},"port":null}`, HostnameInput).port ?? undefined).toBeUndefined();
    expect(read(`{${host},"port":7446}`, HostnameInput).port).toBe(7446);
    expect(() => read(`{${host},"port":70000}`, HostnameInput)).toThrow();
    expect(() => read('{"cert_pem":"a"}', CertificateInput)).toThrow();
  });
});
