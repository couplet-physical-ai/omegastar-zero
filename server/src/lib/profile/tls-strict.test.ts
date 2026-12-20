// Unpinned `pinnedClient` rejects CA leaves and leaves without subject alternative names before request bytes are sent.
// The unpinned cases run in a child that trusts a private root through `NODE_EXTRA_CA_CERTS`.
// Its parent serves certificates and counts the bytes received by each server.
// `tls.test.ts` covers a direct wrong-pin refusal. Here, the wrong pin goes through a `CONNECT` proxy.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server as HttpServer, createServer as createHttpServer } from "node:http";
import { type Socket, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server as TlsServer, createServer as createTlsServer } from "node:tls";

import { PIN_MISMATCH, type PinnedClient, fingerprintOf, pinnedClient } from "./tls.ts";

interface Pem {
  cert: string;
  key: string;
  fingerprint: string;
}

/// What the child process does: one request to `url`, its outcome written to `out`. Set only in the child.
interface ChildCase {
  name: string;
  url: string;
  out: string;
}

const CHILD_ENV = "OMZ_PROFILE_TLS_STRICT_CASE";
const CHILD: ChildCase | undefined =
  process.env[CHILD_ENV] === undefined ? undefined : (JSON.parse(process.env[CHILD_ENV]) as ChildCase);

let dir = "";

function openssl(args: string[]): void {
  const run = Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  if (run.exitCode !== 0) throw new Error(`openssl ${args.join(" ")}: ${run.stderr.toString()}`);
}

function pem(name: string): Pem {
  const cert = readFileSync(join(dir, `${name}.crt`), "utf8");
  return { cert, key: readFileSync(join(dir, `${name}.key`), "utf8"), fingerprint: fingerprintOf(new X509Certificate(cert).raw) };
}

const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];

/// A leaf the trusted root signs, with these extensions.
function issue(name: string, subject: string, extensions: string): Pem {
  openssl(["req", "-new", ...EC, "-subj", subject, "-keyout", `${name}.key`, "-out", `${name}.csr`]);
  writeFileSync(join(dir, `${name}.ext`), extensions);
  openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "root.crt", "-CAkey", "root.key", "-CAcreateserial", "-days", "2", "-extfile", `${name}.ext`, "-out", `${name}.crt`]);
  return pem(name);
}

/// The private root the child process trusts.
let root = "";
/// A normal server leaf: subject alternative names, not a CA, serverAuth.
let normal: Pem;
/// A CA certificate (CA:TRUE, keyCertSign) with the right name, served as the leaf.
let caLeaf: Pem;
/// A leaf whose common name is the host, without a subjectAltName extension.
let noSan: Pem;
/// A self-signed leaf for the pinned cases.
let selfSigned: Pem;

beforeAll(() => {
  if (CHILD !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "omz-profile-tls-strict-"));
  openssl([
    "req", "-x509", ...EC, "-days", "2", "-subj", "/CN=strict-root",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout", "root.key", "-out", "root.crt",
  ]);
  root = join(dir, "root.crt");
  const SERVER = "keyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n";
  normal = issue("normal", "/CN=localhost", `basicConstraints=critical,CA:FALSE\n${SERVER}subjectAltName=DNS:localhost\n`);
  caLeaf = issue(
    "caleaf",
    "/CN=localhost",
    "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\n",
  );
  noSan = issue("nosan", "/CN=localhost", `basicConstraints=critical,CA:FALSE\n${SERVER}`);
  openssl([
    "req", "-x509", ...EC, "-days", "2", "-subj", "/CN=localhost",
    "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", "self.key", "-out", "self.crt",
  ]);
  selfSigned = pem("self");
});

afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

/// The `code` of an error or of the first error down its `cause` chain that has one.
function codeOf(error: unknown): string | undefined {
  for (let current = error; typeof current === "object" && current !== null; current = (current as { cause?: unknown }).cause) {
    const value = (current as { code?: unknown }).code;
    if (typeof value === "string") return value;
  }
  return undefined;
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

async function status(client: PinnedClient, url: string): Promise<number> {
  const answer = await client.fetch(url);
  await answer.arrayBuffer();
  return answer.status;
}

interface Counting {
  port: number;
  /// Decrypted request bytes the server received.
  received(): number;
  /// TCP connections the server accepted (each a TLS handshake attempt).
  connections(): number;
  close(): void;
}

/// A TLS server that counts the connections it gets and the request bytes it receives, and answers `200 ok`.
async function countingServer(identity: { cert: string; key: string }): Promise<Counting> {
  let received = 0;
  let connections = 0;
  const listener: TlsServer = createTlsServer(identity, (socket) => {
    socket.on("error", () => undefined);
    socket.on("data", (data: Buffer) => {
      received += data.length;
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
    });
  });
  listener.on("connection", () => {
    connections += 1;
  });
  listener.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (listener.address() as { port: number }).port,
    received: () => received,
    connections: () => connections,
    close: () => listener.close(),
  };
}

/// Every `code` down an error's `cause` chain.
function codesOf(error: unknown): string[] {
  const codes: string[] = [];
  for (let current = error; typeof current === "object" && current !== null; current = (current as { cause?: unknown }).cause) {
    const value = (current as { code?: unknown }).code;
    if (typeof value === "string") codes.push(value);
  }
  return codes;
}

/// What one unpinned request gave in the child.
type Outcome = { accepted: number } | { refused: string[]; message: string };

/// In the child: runs the case if it is `name`'s and reports whether this process is the child.
async function childRuns(name: string): Promise<boolean> {
  if (CHILD === undefined) return false;
  if (CHILD.name !== name) return true;
  let outcome: Outcome;
  try {
    outcome = { accepted: await status(pinnedClient(), CHILD.url) };
  } catch (error) {
    outcome = { refused: codesOf(error), message: error instanceof Error ? error.message : String(error) };
  }
  writeFileSync(CHILD.out, JSON.stringify(outcome));
  return true;
}

/// Serves `identity` on 127.0.0.1 and has a child process that trusts the private root request
/// `https://localhost:<port>/healthz` without a pin.
async function unpinned(name: string, identity: Pem): Promise<{ outcome: Outcome; received: number; connections: number }> {
  const srv = await countingServer(identity);
  try {
    const out = join(dir, `${name}.json`);
    const env: Record<string, string | undefined> = {
      ...process.env,
      [CHILD_ENV]: JSON.stringify({ name, url: `https://localhost:${srv.port}/healthz`, out } satisfies ChildCase),
      NODE_EXTRA_CA_CERTS: root,
    };
    for (const proxy of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) delete env[proxy];
    const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", name], { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const [exit, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(err).toContain("1 pass");
    expect(exit).toBe(0);
    await Bun.sleep(50);
    return { outcome: JSON.parse(readFileSync(out, "utf8")) as Outcome, received: srv.received(), connections: srv.connections() };
  } finally {
    srv.close();
  }
}

/// A refusal includes `code` in the error chain and delivers no request bytes.
/// A positive connection count confirms the TLS handshake was attempted.
function expectRefused(result: { outcome: Outcome; received: number; connections: number }, code: string): void {
  expect(result.outcome).toEqual({ refused: expect.arrayContaining([code]), message: expect.any(String) });
  expect(result.received).toBe(0);
  expect(result.connections).toBeGreaterThan(0);
}

describe("unpinned strictness", () => {
  // webpki rejects a trusted CA certificate served as the leaf, even when its name matches.
  test("unpinned_refuses_a_ca_certificate_as_the_server_leaf", { timeout: 90_000 }, async () => {
    if (await childRuns("unpinned_refuses_a_ca_certificate_as_the_server_leaf")) return;
    const leaf = new X509Certificate(caLeaf.cert);
    expect([leaf.ca, leaf.subjectAltName, leaf.checkIssued(new X509Certificate(readFileSync(root, "utf8")))]).toEqual([true, "DNS:localhost", true]);
    expectRefused(await unpinned("unpinned_refuses_a_ca_certificate_as_the_server_leaf", caLeaf), "ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
  });

  // webpki matched names against subjectAltName only, never the common name.
  test("unpinned_refuses_a_leaf_without_subject_alt_names", { timeout: 90_000 }, async () => {
    if (await childRuns("unpinned_refuses_a_leaf_without_subject_alt_names")) return;
    const leaf = new X509Certificate(noSan.cert);
    expect([leaf.ca, leaf.subjectAltName, leaf.subject]).toEqual([false, undefined, "CN=localhost"]);
    expectRefused(await unpinned("unpinned_refuses_a_leaf_without_subject_alt_names", noSan), "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
  });

  test("unpinned_accepts_a_normal_leaf", { timeout: 90_000 }, async () => {
    if (await childRuns("unpinned_accepts_a_normal_leaf")) return;
    const result = await unpinned("unpinned_accepts_a_normal_leaf", normal);
    expect(result.outcome).toEqual({ accepted: 200 });
    expect(result.received).toBeGreaterThan(0);
  });
});

describe("pinned leniency", () => {
  // The Rust `Pinned` verifier checks only the pin, without CA or subject-name validation.
  // A matching pin accepts a CA leaf or a leaf without subject alternative names.
  // A mismatching pin rejects either certificate.
  test("a_pin_accepts_a_ca_leaf_and_a_leaf_without_subject_alt_names", { timeout: 30_000 }, async () => {
    if (CHILD !== undefined) return;
    for (const identity of [caLeaf, noSan]) {
      const srv = await countingServer(identity);
      try {
        const url = `https://localhost:${srv.port}/healthz`;
        expect(await status(pinnedClient(identity.fingerprint), url)).toBe(200);
        const before = srv.received();
        expect(before).toBeGreaterThan(0);
        expect(codeOf(await rejection(() => pinnedClient(normal.fingerprint).fetch(url)))).toBe(PIN_MISMATCH);
        await Bun.sleep(50);
        expect(srv.received()).toBe(before);
      } finally {
        srv.close();
      }
    }
  });
});

interface Proxy {
  port: number;
  /// `CONNECT` requests: their target and headers.
  connects: { target: string; headers: IncomingMessage["headers"] }[];
  /// Plain HTTP requests the proxy was asked (none expected: an https destination tunnels).
  requests: string[];
  close(): void;
}

/// An HTTP proxy that opens CONNECT tunnels and records what it was asked.
async function connectProxy(): Promise<Proxy> {
  const connects: Proxy["connects"] = [];
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server: HttpServer = createHttpServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(502).end();
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    connects.push({ target: request.url ?? "", headers: request.headers });
    sockets.add(client);
    client.on("error", () => undefined);
    const [host = "", port = ""] = (request.url ?? "").split(/:(?=\d+$)/);
    const upstream = tcpConnect({ host, port: Number(port) }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    connects,
    requests,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "REQUEST_METHOD"];

/// `pinnedClient(fingerprint)` built while the environment names `proxy` for https (core reads the proxy
/// variables once, when a client is built). The environment is restored afterwards.
function proxiedClient(proxy: string, fingerprint: string): PinnedClient {
  const saved = PROXY_ENV.map((name) => [name, process.env[name]] as const);
  try {
    for (const name of PROXY_ENV) delete process.env[name];
    process.env["HTTPS_PROXY"] = proxy;
    return pinnedClient(fingerprint);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("pins through a proxy", () => {
  // The pin is checked on the TLS connection inside the tunnel, before the request is written.
  // The proxy sees the `CONNECT` request but not the tunneled request in clear text.
  // The server receives the handshake but no request bytes.
  test("a_wrong_pin_through_a_connect_proxy_sends_nothing", { timeout: 30_000 }, async () => {
    if (CHILD !== undefined) return;
    const srv = await countingServer(selfSigned);
    const proxy = await connectProxy();
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      const error = await rejection(() =>
        proxiedClient(proxyUrl, "00".repeat(32)).fetch(url, { method: "POST", body: "secret", headers: { authorization: "Bearer secret" } }),
      );
      expect(codeOf(error)).toBe(PIN_MISMATCH);
      await Bun.sleep(50);
      expect(proxy.connects.map((seen) => seen.target)).toEqual([`127.0.0.1:${srv.port}`]);
      expect(proxy.connects[0]?.headers.authorization).toBeUndefined();
      expect(proxy.requests).toEqual([]);
      expect(srv.connections()).toBe(1);
      expect(srv.received()).toBe(0);

      expect(await status(proxiedClient(proxyUrl, selfSigned.fingerprint), url)).toBe(200);
      expect(proxy.connects.map((seen) => seen.target)).toEqual([`127.0.0.1:${srv.port}`, `127.0.0.1:${srv.port}`]);
      expect(proxy.requests).toEqual([]);
      expect(srv.connections()).toBe(2);
      expect(srv.received()).toBeGreaterThan(0);
    } finally {
      proxy.close();
      srv.close();
    }
  });
});
