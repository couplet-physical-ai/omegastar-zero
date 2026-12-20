import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PinMismatch } from "../../core/index.ts";
import { ClientError, fetchState, type Health, health, pinnedClient } from "./client.ts";
import { SetupState, Step } from "./state.ts";

/// A self-signed certificate for 127.0.0.1, made by openssl (bounded).
function selfSigned(): { cert: string; key: string; fingerprint: string } {
  const dir = mkdtempSync(join(tmpdir(), "omz-client-"));
  try {
    const run = Bun.spawnSync(
      [
        "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=omz-test",
        "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 30_000 },
    );
    if (run.exitCode !== 0) throw new Error(`openssl failed: ${run.stderr.toString()}`);
    const cert = readFileSync(join(dir, "cert.pem"), "utf8");
    const key = readFileSync(join(dir, "key.pem"), "utf8");
    const fingerprint = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
    return { cert, key, fingerprint };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/// A JSON answer with exactly `text` as its body.
function raw(text: string): Response {
  return new Response(text, { headers: { "content-type": "application/json" } });
}

/// `ok`, or the chain of the client error `run` fails with, which must be a decode error (`Http` of serde's).
async function decode(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "ok";
  } catch (error) {
    if (!(error instanceof ClientError) || error.kind !== "Http" || !(error.source instanceof Error)) throw error;
    // Our own text; the decoder's text after it follows the library.
    expect(error.message).toBe("request to the server failed");
    return "refused";
  }
}

function rawBytes(...parts: (string | number[])[]): Response {
  const bytes = Uint8Array.from(parts.flatMap((part) => (typeof part === "string" ? [...Buffer.from(part)] : part)));
  return new Response(bytes, { headers: { "content-type": "application/json" } });
}

function state(request: Request): Response {
  const current = SetupState.fromSteps([Step.new("images")]);
  const auth = request.headers.get("authorization");
  if (auth === null) return Response.json(current);
  if (auth === "Setup tok") return Response.json({ ...current, pairing_code: "OMZ1-x" });
  return new Response("wrong token", { status: 401 });
}

let tls: { cert: string; key: string; fingerprint: string };
let server: ReturnType<typeof Bun.serve>;
let base: string;
let hits = 0;

beforeAll(() => {
  tls = selfSigned();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: tls.cert, key: tls.key },
    fetch(request) {
      hits += 1;
      const path = new URL(request.url).pathname;
      if (path === "/healthz") {
        return Response.json({ ok: true, version: "1.2.3", mode: "starting", services: { zulip: "starting" } });
      }
      if (path === "/api/setup/state") return state(request);
      if (path === "/chunked") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("hello "));
            controller.enqueue(new TextEncoder().encode("world"));
            controller.close();
          },
        });
        return new Response(body);
      }
      if (path === "/echo") {
        return request.text().then((text) => Response.json({ method: request.method, text }));
      }
      if (path === "/redirect") return Response.redirect("/healthz", 302);
      // node:http adds a `connection` header line reqwest did not send (release notes); the rest is reqwest's.
      if (path === "/headers") {
        return Response.json([...request.headers.keys()].filter((name) => name !== "connection"));
      }
      if (path === "/text/healthz") return new Response("hello");
      // `/healthz` in setup mode: no `services` key (Rust: `#[serde(default)]`).
      if (path === "/setup/healthz") return raw('{"ok":true,"version":"1.2.3","mode":"setup"}');
      if (path === "/null/healthz") return raw('{"ok":true,"version":"1.2.3","mode":"setup","services":null}');
      if (path === "/sparse/api/setup/state") return raw('{"phase":"images","steps":[],"done":false,"pairing_code":null}');
      if (path === "/float/api/setup/state") {
        return raw(
          '{"phase":"images","steps":[{"id":"images","label":"x","status":"running","progress":50.0,"detail":""}],"needs":null,"done":false}',
        );
      }
      // A later duplicate key wins in the `BTreeMap`, whose keys come out in byte order.
      if (path === "/map/healthz") {
        return raw('{"ok":true,"version":"1","mode":"m","services":{"b":"x","a":"y","b":"z"}}');
      }
      if (path === "/dup/healthz") return raw('{"ok":true,"ok":false}');
      if (path === "/enum/api/setup/state") return raw('{"phase":{1:null}}');
      if (path === "/eof/api/setup/state") return raw('{"phase":{');
      // Bytes that are not UTF-8 are refused in a kept string.
      // The whole answer is parsed first, so they are refused in an ignored one too.
      if (path === "/badkept/healthz") return rawBytes('{"ok":true,"version":"', [0xff], '","mode":"m"}');
      if (path === "/badskipped/healthz") return rawBytes('{"x":"', [0xff], '","ok":true,"version":"1","mode":"m"}');
      if (path === "/slow/healthz") return Bun.sleep(5_000).then(() => new Response("late"));
      return new Response("nope", { status: 404 });
    },
  });
  base = `https://127.0.0.1:${server.port}`;
});

afterAll(() => {
  void server.stop(true);
});

describe("client", () => {
  test("the pinned client trusts only its certificate", async () => {
    const client = pinnedClient(` ${tls.fingerprint.toUpperCase()} `);
    const expected: Health = { ok: true, version: "1.2.3", mode: "starting", services: { zulip: "starting" } };
    expect(await health(client, base)).toEqual(expected);
    const anonymous = await fetchState(client, base, undefined);
    expect(anonymous.pairing_code).toBeUndefined();
    expect(anonymous.steps.length).toBe(1);
    const holder = await fetchState(client, base, "tok");
    expect(holder.pairing_code).toBe("OMZ1-x");
    let refused: unknown;
    try {
      await fetchState(client, base, "bad");
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ClientError);
    expect((refused as ClientError).variant).toEqual({ kind: "Status", status: 401, body: "wrong token" });

    const before = hits;
    const stranger = pinnedClient("ab".repeat(32));
    let failed: unknown;
    try {
      await health(stranger, base);
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(ClientError);
    expect((failed as ClientError).kind).toBe("Http");
    expect((failed as ClientError).source).toBeInstanceOf(PinMismatch);
    // The handshake failed the pin before any request byte was sent.
    expect(hits).toBe(before);
  });

  // The client under the pin (no Rust twin; reqwest did this).
  test("the pinned client speaks HTTP/1.1 like fetch", async () => {
    const client = pinnedClient(tls.fingerprint);
    const chunked = await client(`${base}/chunked`);
    expect(chunked.status).toBe(200);
    expect(await chunked.text()).toBe("hello world");
    const echo = await client(`${base}/echo`, { method: "POST", body: "payload" });
    expect(await echo.json()).toEqual({ method: "POST", text: "payload" });
    const redirected = await client(`${base}/redirect`);
    expect(redirected.status).toBe(200);
    expect(((await redirected.json()) as Health).version).toBe("1.2.3");
    // reqwest's pinned client set no User-Agent.
    expect(await (await client(`${base}/headers`)).json()).toEqual(["accept", "host"]);
    const missing = await client(`${base}/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("nope");
  });

  test("a signal cancels the request", async () => {
    const client = pinnedClient(tls.fingerprint);
    const controller = new AbortController();
    const pending = health(client, `${base}/slow`, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("stop")), 100);
    await expect(pending).rejects.toThrow("stop");
  });

  test("a body that is not the type fails as a decode error", async () => {
    const client = pinnedClient(tls.fingerprint);
    let failed: unknown;
    try {
      await health(client, `${base}/text`);
    } catch (error) {
      failed = error;
    }
    expect((failed as ClientError).kind).toBe("Http");
    expect((failed as ClientError).source).toBeInstanceOf(Error);
    expect((failed as ClientError).message).toBe("request to the server failed");
  });

  // Decoding follows serde: an `Option` accepts a missing key or `null`.
  // `#[serde(default)]` applies only to missing keys. A `u8` rejects floats.
  test("answers are read with serde's optionality and integer rules", async () => {
    const client = pinnedClient(tls.fingerprint);
    expect(await health(client, `${base}/setup`)).toEqual({ ok: true, version: "1.2.3", mode: "setup", services: {} });
    expect(await decode(health(client, `${base}/null`))).toBe("refused");
    const sparse = await fetchState(client, `${base}/sparse`);
    expect(sparse.needs).toBeNull();
    expect("pairing_code" in sparse).toBe(false);
    expect(await decode(fetchState(client, `${base}/float`))).toBe("refused");
    const map = await health(client, `${base}/map`);
    expect(Object.entries(map.services)).toEqual([
      ["a", "y"],
      ["b", "z"],
    ]);
    expect(await decode(health(client, `${base}/dup`))).toBe("refused");
    // serde_json's `deserialize_enum` for a unit enum: a key that is not a string, the end inside the map.
    expect(await decode(fetchState(client, `${base}/enum`))).toBe("refused");
    expect(await decode(fetchState(client, `${base}/eof`))).toBe("refused");
    expect(await decode(health(client, `${base}/badkept`))).toBe("refused");
    expect(await decode(health(client, `${base}/badskipped`))).toBe("refused");
  });
});

// The Rust pinned verifier trusts the certificate pin alone.
// It accepts a CA certificate used as the server certificate or a leaf without subjectAltName when its pin matches.
// Platform-verified clients reject those certificates.
describe("the pin alone decides", () => {
  const dir = join(import.meta.dir, "..", "..", "core", "testdata", "tls");

  for (const name of ["caleaf", "nosan"]) {
    test(`a pinned ${name} certificate is accepted`, async () => {
      const combined = readFileSync(join(dir, `${name}.pem`), "utf8");
      const pinned = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        tls: { cert: combined, key: combined },
        fetch: () => Response.json({ ok: true, version: "1", mode: "m", services: {} }),
      });
      try {
        const pin = createHash("sha256").update(new X509Certificate(combined).raw).digest("hex");
        const answer = await health(pinnedClient(pin), `https://127.0.0.1:${pinned.port}`);
        expect(answer).toEqual({ ok: true, version: "1", mode: "m", services: {} });
      } finally {
        void pinned.stop(true);
      }
    });
  }
});
