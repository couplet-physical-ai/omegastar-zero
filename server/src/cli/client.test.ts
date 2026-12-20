import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Overrides, type Profile, Profiles, type Resolved, Secret } from "../lib/profile/index.ts";
import {
  Answer,
  ApiError,
  Client,
  UsageError,
  type Writer,
  apiError,
  upstreamHint,
  authorization,
  follow,
  plainHex,
  repin,
  request,
  VERSION_HEADER,
} from "./client.ts";
import { VERSION as CLI_VERSION } from "./commands.ts";
import { chain, find } from "./errors.ts";
import { jsonEqual } from "./json.ts";

/** A zip archive with one stored file `a.txt`, holding bytes that are not UTF-8. */
function zip(): Uint8Array {
  return Uint8Array.from([
    ...new TextEncoder().encode("PK\x03\x04\x14\x00\x00\x00\x00\x00"),
    0xff,
    0xfe,
    0x9c,
    0x00,
    0x80,
    ...new TextEncoder().encode("a.txt"),
    0xc3,
    0x28,
    ...new TextEncoder().encode("PK\x05\x06"),
    ...new Uint8Array(18),
  ]);
}

/** A writer that keeps what it is given. */
function collect(): Writer & { bytes(): Uint8Array } {
  const chunks: Uint8Array[] = [];
  return {
    write(chunk) {
      chunks.push(chunk);
    },
    bytes() {
      return Uint8Array.from(chunks.flatMap((chunk) => [...chunk]));
    },
  };
}

const pinned = (fingerprint?: string): Profile => ({ url: "https://203.0.113.7:7443", fingerprint });
const resolved = (): Resolved => ({ name: "work", profile: { url: "https://203.0.113.7:7443" } });
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("answers", () => {
  test("a file answer is written byte for byte", async () => {
    const bytes = zip();
    const answer = Answer.read("application/zip", bytes);
    expect(answer.kind).toBe("File");
    expect(answer.contentType).toBe("application/zip");
    expect(answer.bytes).toEqual(bytes);
    const out = collect();
    await answer.write("Human", out, "Pipe");
    expect(out.bytes()).toEqual(bytes);
    const refused = await answer.write("Json", collect(), "Terminal").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UsageError);
    expect(String((refused as Error).message)).toBe(
      `the answer is a file (application/zip, ${bytes.length} bytes): send it to a file, as in \`> export.zip\``,
    );
    const value = answer.intoValue();
    expect(typeof value === "string" && value.includes("\ufffd")).toBe(true);
    expect(Answer.read("", Uint8Array.from([0xff, 0xfe])).kind).toBe("File");
    expect(Answer.read("application/octet-stream", text("plain ascii")).kind).toBe("File");
  });

  test("json and text answers print as before", async () => {
    const empty = Answer.read("application/zip", new Uint8Array());
    expect(empty.kind).toBe("Json");
    expect(empty.value).toBeNull();
    const json = Answer.read("application/octet-stream", text('{"a": 1}'));
    expect(json.kind).toBe("Json");
    expect(jsonEqual(json.value, { a: 1 })).toBe(true);
    for (const kind of ["", "text/markdown; charset=utf-8", "application/xml", "application/problem+json"]) {
      const answer = Answer.read(kind, text("# Café"));
      expect(answer.kind).toBe("Json");
      expect(answer.value).toBe("# Café");
    }
    const out = collect();
    await Answer.json({ a: 1 }).write("Json", out, "Terminal");
    expect(new TextDecoder().decode(out.bytes())).toBe('{\n  "a": 1\n}\n');
    const nothing = collect();
    await Answer.json(null).write("Human", nothing, "Terminal");
    expect(nothing.bytes()).toEqual(new Uint8Array());
    expect(Answer.read("TEXT/PLAIN", text("\ufeffhi")).value).toBe("\ufeffhi");
  });
});

describe("profiles", () => {
  test("a saved profile pins the new certificate only when it pinned the old one", () => {
    const profiles = new Profiles();
    const old = "ab".repeat(32);
    const next = "cd".repeat(32);
    profiles.upsert("work", pinned(`${"AB:".repeat(31)}AB`));
    profiles.upsert("domain", pinned(undefined));
    expect(repin(profiles, "other", old, next)).toBe(false);
    expect(repin(profiles, "domain", old, next)).toBe(false);
    expect(profiles.profiles.get("domain")?.fingerprint).toBeUndefined();
    expect(repin(profiles, "work", "ef".repeat(32), next)).toBe(false);
    expect(repin(profiles, "work", old, next)).toBe(true);
    expect(profiles.profiles.get("work")?.fingerprint).toBe(next);
    expect(repin(profiles, "work", old, next)).toBe(false);
  });

  test("only a saved profile used as saved follows the domain", () => {
    const saved = Client.resolved(resolved(), new Overrides());
    expect(saved.savedAs).toBe("work");
    const url = Object.assign(new Overrides(), { url: "https://203.0.113.8:7443" });
    expect(Client.resolved(resolved(), url).savedAs).toBeUndefined();
    const pin = Object.assign(new Overrides(), { fingerprint: "ab".repeat(32) });
    expect(Client.resolved(resolved(), pin).savedAs).toBeUndefined();
  });

  test("a saved profile follows the server to its domain once", () => {
    const profiles = new Profiles();
    profiles.upsert("work", {
      url: "https://203.0.113.7:7443",
      fingerprint: "ab".repeat(32),
      apiKey: new Secret("omz_k"),
    });
    const from = "https://203.0.113.7:7443";
    const to = "https://work.example.com";
    expect(follow(profiles, "other", from, to)).toBe(false);
    expect(follow(profiles, "work", from, to)).toBe(true);
    const work = profiles.profiles.get("work");
    expect(work?.url).toBe(to);
    expect(work?.fingerprint).toBeUndefined();
    expect(work?.apiKey?.expose()).toBe("omz_k");
    expect(follow(profiles, "work", from, "https://elsewhere.example.com")).toBe(false);
    expect(profiles.profiles.get("work")?.url).toBe(to);
  });

  test("fingerprints compare as plain hex", () => {
    expect(plainHex(" AB:cd:EF \n")).toBe("abcdef");
  });

  test("the best credential goes first, the setup token when asked", () => {
    const all: Profile = {
      url: "https://x",
      apiKey: new Secret("k"),
      session: new Secret("s"),
      setupToken: new Secret("t"),
    };
    expect(authorization(all, "Best")).toBe("Bearer k");
    expect(authorization(all, "Setup")).toBe("Setup t");
    expect(authorization({ url: "https://x", session: new Secret("s") }, "Setup")).toBe("Bearer s");
    expect(authorization({ url: "https://x", setupToken: new Secret("t") }, "Best")).toBe("Setup t");
    expect(authorization({ url: "https://x" }, "Best")).toBeUndefined();
  });
});

describe("requests", () => {
  test("requests carry an upper-case method and an optional JSON body", () => {
    expect(request("get", "/api/x")).toEqual({ method: "GET", uri: "/api/x", body: null });
    expect(request("pAtch", "/api/x", null)).toEqual({ method: "PATCH", uri: "/api/x", body: { kind: "Json", value: null } });
  });

  test("API errors read the error object, else the body", () => {
    const full = apiError(409, { error: { code: "taken", message: "already there", hint: "pick another" } });
    expect(full.display()).toBe("409 taken: already there\nhint: pick another");
    expect(apiError(502, "Bad Gateway").display()).toBe("502 http_error: Bad Gateway");
    expect(apiError(500, null).display()).toBe("500 http_error: null");
    expect(apiError(500, { b: 1, a: [2] }).display()).toBe('500 http_error: {"a":[2],"b":1}');
    expect(apiError(400, { error: { code: 7 } }).display()).toBe('400 http_error: {"error":{"code":7}}');
  });
});

describe("calls", () => {
  type Seen = { method: string; path: string; headers: Record<string, string>; body: string };
  const seen: Seen[] = [];
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const headers: Record<string, string> = {};
        req.headers.forEach((value, key) => {
          headers[key] = value;
        });
        seen.push({ method: req.method, path: url.pathname + url.search, headers, body: await req.text() });
        switch (url.pathname) {
          case "/ok":
            return Response.json({ z: 1, a: [true] });
          case "/empty":
            return new Response(null, { status: 204 });
          case "/zip":
            return new Response(zip(), { headers: { "content-type": "application/zip" } });
          case "/older":
            return new Response("[]", { headers: { "x-omz-version": "0.0.1" } });
          case "/missing":
            return Response.json({ error: { code: "not_found", message: "no such thing" } }, { status: 404 });
          default:
            return new Response("plain failure", { status: 500, headers: { "content-type": "text/plain" } });
        }
      },
    });
  });

  afterAll(() => {
    void server.stop(true);
  });

  const client = (): Client => new Client({ url: `http://127.0.0.1:${server.port}/`, apiKey: new Secret("omz_k") });

  test("a JSON body is sent compact with sorted keys and the API key", async () => {
    const value = await client().send(request("post", "/ok?x=1", { b: 2, a: 1 }), "Best");
    expect(jsonEqual(value, { a: [true], z: 1 })).toBe(true);
    const last = seen.at(-1);
    expect(last?.method).toBe("POST");
    expect(last?.path).toBe("/ok?x=1");
    expect(last?.body).toBe('{"a":1,"b":2}');
    expect(last?.headers.accept).toBe("application/json");
    expect(last?.headers.authorization).toBe("Bearer omz_k");
    expect(last?.headers["content-type"]).toBe("application/json");
  });

  test("answers come back as JSON, null or a file", async () => {
    expect(await client().send(request("GET", "/empty"), "Best")).toBeNull();
    expect(seen.at(-1)?.headers["content-type"]).toBeUndefined();
    const file = await client().sendAnswer(request("GET", "/zip"), "Best");
    expect(file.kind).toBe("File");
    expect(file.bytes).toEqual(zip());
    expect(await client().send(request("GET", "/older"), "Best")).toEqual([]);
  });

  test("failures become API errors", async () => {
    const missing = await client().send(request("GET", "/missing"), "Best").catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ApiError);
    expect((missing as ApiError).display()).toBe("404 not_found: no such thing");
    const plain = await client().send(request("GET", "/broken"), "Best").catch((error: unknown) => error);
    expect((plain as ApiError).display()).toBe("500 http_error: plain failure");
  });

  test("local root access replaces every other credential", async () => {
    const local = Client.local({ url: `http://127.0.0.1:${server.port}`, apiKey: new Secret("k") }, new Secret("Local root"));
    expect(local.localHeader()).toBe("Local root");
    await local.send(request("GET", "/ok"), "Best");
    expect(seen.at(-1)?.headers.authorization).toBe("Local root");
    expect(client().localHeader()).toBeUndefined();
  });

  test("a bad method is a usage error and an unreachable server says where", async () => {
    const bad = await client().send(request("BAD METHOD", "/ok"), "Best").catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(UsageError);
    expect((bad as Error).message).toBe("invalid HTTP method: BAD METHOD");
    const empty = await client().send({ method: "", uri: "/ok", body: null }, "Best").catch((error: unknown) => error);
    expect((empty as Error).message).toBe("invalid HTTP method: ");
    const gone = new Client({ url: "http://127.0.0.1:9" });
    const failed = await gone.send(request("GET", "/x"), "Best").catch((error: unknown) => error);
    expect(chain(failed).startsWith("cannot reach http://127.0.0.1:9/x")).toBe(true);
    expect(find(failed, ApiError)).toBeUndefined();
  });
});

describe("the client's own names for the update library's values", () => {
  test("the version header and the version agree with the update library", async () => {
    const update = await import("../lib/update/index.ts");
    expect(VERSION_HEADER).toBe(update.VERSION_HEADER);
    expect(CLI_VERSION).toBe(update.CURRENT);
  });
});

describe("a connection's upstream refusing", () => {
  test("a 401 or 403 in the upstream's own shape points at the stored secret", () => {
    const refused = upstreamHint("/api/v1/connections/cx-quotes/proxy/v2/quotes?x=1", apiError(401, { detail: "bad token" }));
    expect(refused.display()).toBe(
      '401 http_error: {"detail":"bad token"}\nhint: cx-quotes answered 401, not this server: the connection\'s stored secret may be stale. An admin replaces it with `omzero connections secret set cx-quotes`.',
    );
    expect(upstreamHint("/api/v1/connections/cx/proxy", apiError(403, "no")).hint).toContain("cx answered 403");
  });

  test("this server's own refusals, other statuses and other paths stay as they are", () => {
    const own = apiError(401, { error: { code: "unauthorized", message: "sign-in required", hint: "" } });
    expect(upstreamHint("/api/v1/connections/cx/proxy/a", own)).toBe(own);
    const missing = apiError(404, "nope");
    expect(upstreamHint("/api/v1/connections/cx/proxy/a", missing)).toBe(missing);
    const elsewhere = apiError(401, "no");
    expect(upstreamHint("/api/v1/connections/cx", elsewhere)).toBe(elsewhere);
  });
});

describe("a server whose certificate is not the pinned one", () => {
  let dir = "";
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omz-cli-pin-"));
    const args = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1"];
    const names = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", "k.pem", "-out", "c.pem"];
    const made = Bun.spawnSync(["openssl", ...args, ...names], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    if (made.exitCode !== 0) throw new Error(`openssl: ${made.stderr.toString()}`);
    const tls = { cert: readFileSync(join(dir, "c.pem"), "utf8"), key: readFileSync(join(dir, "k.pem"), "utf8") };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", tls, fetch: () => Response.json({}) });
  });

  afterAll(() => {
    void server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a reinstalled server's certificate says how to pin the new one", async () => {
    const url = `https://127.0.0.1:${server.port}`;
    const client = new Client({ url, fingerprint: "00".repeat(32), apiKey: new Secret("omz_k") }, undefined, "work");
    const failed = await client.send(request("GET", "/api/v1/services"), "Best").catch((error: unknown) => error);
    const [first, ...hints] = chain(failed).split("\n");
    expect(first).toStartWith(`cannot reach ${url}/api/v1/services`);
    expect(first).toContain("invalid peer certificate: ApplicationVerificationFailure");
    expect(hints).toHaveLength(3);
    expect(hints.every((line) => line.startsWith("hint: "))).toBe(true);
    expect(hints.join("\n")).toContain("reinstalled");
    expect(hints.join("\n")).toContain("`omzero setup pair <code> --profile work`");
    expect(hints.join("\n")).toContain(`\`omzero login ${url} --fingerprint <sha256> --email <you> --profile work\``);
    expect(find(failed, ApiError)).toBeUndefined();
  });

  test("other failures to connect keep their text without the certificate advice", async () => {
    const gone = new Client({ url: "https://127.0.0.1:9", fingerprint: "00".repeat(32) }, undefined, "work");
    const failed = await gone.send(request("GET", "/x"), "Best").catch((error: unknown) => error);
    expect(chain(failed)).toStartWith("cannot reach https://127.0.0.1:9/x");
    expect(chain(failed)).not.toContain("hint:");
  });
});
