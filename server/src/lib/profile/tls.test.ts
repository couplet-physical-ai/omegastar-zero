import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { gzipSync } from "node:zlib";

import { PinMismatch } from "../../core/http.ts";
import { VERSION } from "../../core/version.ts";
import { ProfileError } from "./errors.ts";
import { PairingCode } from "./pairing.ts";
import {
  type Certificate,
  PIN_MISMATCH,
  type PinnedClient,
  type PinnedInit,
  connect,
  fingerprintOf,
  pinnedClient,
  probeCertificate,
  tlsConfig,
} from "./tls.ts";

interface Pem {
  cert: string;
  key: string;
  fingerprint: string;
}

/// Child-process input for `unpinned_connections_refuse_untrusted_certificates_before_any_byte`.
/// The parent sends planned cases through `OMZ_PROFILE_TLS_CASES`.
/// The child trusts the test root using `NODE_EXTRA_CA_CERTS`.
const CHILD_CASES = process.env.OMZ_PROFILE_TLS_CASES;
const UNPINNED_TEST = "unpinned_connections_refuse_untrusted_certificates_before_any_byte";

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
/// A self-signed certificate for `localhost`, as the Rust tests' rcgen one: no name of the test addresses.
let selfSigned: Pem;
/// A leaf issued by a private CA and served without it, like a Proxmox node certificate.
let issued: Pem;
/// A self-signed certificate that expired in 2020.
let expired: Pem;

beforeAll(() => {
  if (CHILD_CASES !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "omz-profile-tls-"));
  openssl([
    "req", "-x509", ...EC, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", "self.key", "-out", "self.crt",
  ]);
  selfSigned = pem("self");
  openssl(["req", "-x509", ...EC, "-days", "2", "-subj", "/CN=test-ca", "-keyout", "ca.key", "-out", "ca.crt"]);
  openssl(["req", "-new", ...EC, "-subj", "/CN=leaf", "-keyout", "leaf.key", "-out", "leaf.csr"]);
  writeFileSync(join(dir, "leaf.ext"), "basicConstraints=CA:FALSE\nsubjectAltName=DNS:leaf.example\n");
  openssl(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "leaf.ext", "-out", "leaf.crt"]);
  issued = pem("leaf");
  writeFileSync(join(dir, "index.txt"), "");
  writeFileSync(join(dir, "serial"), "01\n");
  writeFileSync(
    join(dir, "ca.cnf"),
    `[ ca ]\ndefault_ca = c\n[ c ]\ndir = ${dir}\ndatabase = ${dir}/index.txt\nnew_certs_dir = ${dir}\nserial = ${dir}/serial\ndefault_md = sha256\npolicy = p\nunique_subject = no\n[ p ]\ncommonName = supplied\n`,
  );
  openssl(["req", "-new", ...EC, "-subj", "/CN=old", "-keyout", "old.key", "-out", "old.csr"]);
  openssl(["ca", "-batch", "-config", "ca.cnf", "-selfsign", "-keyfile", "old.key", "-in", "old.csr", "-startdate", "20200101000000Z", "-enddate", "20200102000000Z", "-out", "old.crt"]);
  expired = pem("old");
});

afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

interface Seen {
  host: string;
  headers: Record<string, string>;
}

interface Server {
  port: number;
  fingerprint: string;
  /// The requests that reached the server.
  seen: Seen[];
  stop(): void;
}

/// An HTTPS server on `hostname` that answers `/healthz` with `{"ok":true}` (or `status`) and records each request.
function server(identity: Pem = selfSigned, options: { hostname?: string; port?: number; status?: number } = {}): Server {
  const seen: Seen[] = [];
  const served = Bun.serve({
    port: options.port ?? 0,
    hostname: options.hostname ?? "127.0.0.1",
    tls: { cert: identity.cert, key: identity.key },
    fetch: (request) => {
      const url = new URL(request.url);
      seen.push({ host: url.hostname, headers: Object.fromEntries(request.headers) });
      if (options.status !== undefined) return new Response("no", { status: options.status });
      return url.pathname === "/healthz" ? new Response('{"ok":true}') : new Response("missing", { status: 404 });
    },
  });
  return { port: served.port as number, fingerprint: identity.fingerprint, seen, stop: () => served.stop(true) };
}

function code(hosts: string[], port: number, fingerprint: string): PairingCode {
  return new PairingCode({ version: 1, hosts, port, token: "t", fingerprint });
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/// The `code` of an error or of the first error down its `cause` chain that has one.
function codeOf(error: unknown): string | undefined {
  for (let current = error; typeof current === "object" && current !== null; current = (current as { cause?: unknown }).cause) {
    const value = (current as { code?: unknown }).code;
    if (typeof value === "string") return value;
  }
  return undefined;
}

async function status(client: PinnedClient, url: string, init?: PinnedInit): Promise<number> {
  const answer = await client.fetch(url, init);
  await answer.arrayBuffer();
  return answer.status;
}

/// A port nothing listens on.
async function closedPort(): Promise<number> {
  const listener: TcpServer = createTcpServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

/// A TLS server that counts the request bytes it receives and answers `200 ok`.
async function countingServer(
  identity: { cert: string; key: string },
  host = "127.0.0.1",
): Promise<{ port: number; received(): number; open(): number; close(): void }> {
  let received = 0;
  let open = 0;
  const listener: TlsServer = createTlsServer(identity, (socket) => {
    open += 1;
    socket.on("close", () => {
      open -= 1;
    });
    socket.on("error", () => undefined);
    socket.on("data", (data: Buffer) => {
      received += data.length;
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
    });
  });
  listener.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, host, resolve);
  });
  return { port: (listener.address() as { port: number }).port, received: () => received, open: () => open, close: () => listener.close() };
}

describe("tls", () => {
  test("pinned_client_accepts_only_the_pinned_leaf", async () => {
    const srv = server();
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      expect(await status(pinnedClient(srv.fingerprint), url)).toBe(200);
      const colons = (srv.fingerprint.match(/../g) as string[]).map((pair) => pair.toUpperCase()).join(":");
      expect(await status(pinnedClient(colons), url)).toBe(200);
      expect(codeOf(await rejection(() => pinnedClient("00".repeat(32)).fetch(url)))).toBe(PIN_MISMATCH);
      expect(codeOf(await rejection(() => pinnedClient(undefined).fetch(url)))).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
    } finally {
      srv.stop();
    }
  });

  // Rust builds reqwest clients from `tls_config`. Bun `fetch` cannot accept self-signed leaves through TLS options.
  // A pin fails closed until the leaf chain verifies. Adding the leaf as trusted `ca` lets these tests check that state.
  // Without a pin, the client follows the platform's rejection.
  test("tls_config_pins_like_the_client_and_falls_back_to_the_platform", async () => {
    const srv = server();
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      const fetchWith = (tls: object): Promise<Response> => fetch(url, { tls } as RequestInit);
      const trusted = { ca: selfSigned.cert };
      expect((await fetchWith({ ...tlsConfig(srv.fingerprint), ...trusted })).status).toBe(200);
      const wrong = await rejection(() => fetchWith({ ...tlsConfig("00".repeat(32)), ...trusted }));
      expect(codeOf(wrong)).toBe(PIN_MISMATCH);
      expect(await rejection(() => fetchWith(tlsConfig(srv.fingerprint)))).toBeInstanceOf(Error);
      expect(await rejection(() => fetchWith(tlsConfig("")))).toBeInstanceOf(Error);
      expect(await rejection(() => fetchWith(tlsConfig(null)))).toBeInstanceOf(Error);
      expect(await rejection(() => fetchWith(tlsConfig(undefined)))).toBeInstanceOf(Error);
      for (const fingerprint of [srv.fingerprint, undefined]) {
        const config = tlsConfig(fingerprint);
        expect(config.ALPNProtocols).toBe("http/1.1");
        expect(config.rejectUnauthorized).toBe(true);
        expect(pinnedClient(fingerprint).tls.ALPNProtocols).toBe("http/1.1");
      }
      expect((thrown(() => tlsConfig("abcd")) as ProfileError).kind).toBe("fingerprint");
    } finally {
      srv.stop();
    }
  });

  test("malformed_fingerprints_are_rejected", () => {
    for (const bad of ["zz", "abcd", "0".repeat(63)]) {
      const error = thrown(() => pinnedClient(bad)) as ProfileError;
      expect([bad, error.kind]).toEqual([bad, "fingerprint"]);
      expect(error.message).toBe("the certificate fingerprint must be 64 hex characters");
    }
  });

  test("connect_returns_the_first_address_that_answers", async () => {
    const srv = server();
    try {
      const connected = await connect(code(["127.0.0.2", "127.0.0.1"], srv.port, srv.fingerprint));
      expect(connected.url).toBe(`https://127.0.0.1:${srv.port}`);
      expect(await status(connected.client, `${connected.url}/healthz`)).toBe(200);
    } finally {
      srv.stop();
    }
  });

  test("connect_fails_when_no_address_presents_the_pinned_cert", async () => {
    const srv = server();
    try {
      const error = (await rejection(() => connect(code(["127.0.0.2", "127.0.0.1"], srv.port, "11".repeat(32))))) as ProfileError;
      expect(error.kind).toBe("unreachable");
      const tried = error.tried as string;
      expect(tried).toContain("https://127.0.0.2:");
      expect(tried).toContain("; https://127.0.0.1:");
      expect(error.message).toBe(`no address in the pairing code answered: ${tried}`);
      // The pinned certificate was never seen, so no request reached the server.
      expect(srv.seen).toEqual([]);
    } finally {
      srv.stop();
    }
  });

  test("probing_shows_the_fingerprint_of_an_untrusted_certificate", async () => {
    const srv = await countingServer(selfSigned);
    try {
      expect(await probeCertificate(`https://127.0.0.1:${srv.port}/`)).toEqual({
        kind: "Untrusted",
        fingerprint: selfSigned.fingerprint,
      });
      // Neither the trusted attempt nor the look at the certificate sent a request byte.
      await Bun.sleep(50);
      expect(srv.received()).toBe(0);
      expect(srv.open()).toBe(0);
    } finally {
      srv.close();
    }
    const closed = `127.0.0.1:${await closedPort()}`;
    const error = (await rejection(() => probeCertificate(`https://${closed}`))) as ProfileError;
    expect(error.kind).toBe("unreachable");
    expect(error.tried).toStartWith(`https://${closed} (`);
    expect(error.tried).toEndWith(")");
    // Without TLS there is no certificate to see: the reason nothing answered.
    const plain = (await rejection(() => probeCertificate(`http://${closed}`))) as ProfileError;
    expect(plain.kind).toBe("unreachable");
    expect(plain.tried).toStartWith(`http://${closed} (`);
  });
});

describe("pins", () => {
  test("a_pin_mismatch_has_the_cert_pin_mismatch_code", async () => {
    const srv = server();
    try {
      const error = await rejection(() => pinnedClient("00".repeat(32)).fetch(`https://127.0.0.1:${srv.port}/healthz`));
      expect(error).toBeInstanceOf(PinMismatch);
      expect((error as { code?: string }).code).toBe(PIN_MISMATCH);
      expect(PIN_MISMATCH).toBe("ERR_TLS_CERT_PIN_MISMATCH");
    } finally {
      srv.stop();
    }
  });

  test("no_request_byte_reaches_a_server_with_another_certificate", async () => {
    const srv = await countingServer(selfSigned);
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      const error = await rejection(() =>
        pinnedClient("00".repeat(32)).fetch(url, { method: "POST", body: "secret", headers: { authorization: "Bearer secret" } }),
      );
      expect(codeOf(error)).toBe(PIN_MISMATCH);
      await Bun.sleep(50);
      expect(srv.received()).toBe(0);
      expect(srv.open()).toBe(0);
      expect(await status(pinnedClient(selfSigned.fingerprint), url)).toBe(200);
      expect(srv.received()).toBeGreaterThan(0);
    } finally {
      srv.close();
    }
  });

  // A pin accepts its leaf regardless of its name, issuer, or dates. The certificates do not name 127.0.0.1.
  test("a_pin_ignores_name_issuer_and_dates_as_the_rust_verifier_does", async () => {
    for (const identity of [selfSigned, issued, expired]) {
      const srv = server(identity);
      try {
        const url = `https://127.0.0.1:${srv.port}/healthz`;
        expect(await status(pinnedClient(identity.fingerprint), url)).toBe(200);
        const other = identity === selfSigned ? issued : selfSigned;
        expect(codeOf(await rejection(() => pinnedClient(other.fingerprint).fetch(url)))).toBe(PIN_MISMATCH);
        expect(await probeCertificate(`https://127.0.0.1:${srv.port}`)).toEqual({
          kind: "Untrusted",
          fingerprint: identity.fingerprint,
        });
      } finally {
        srv.stop();
      }
    }
  });

  // The pin is the SHA-256 of the leaf the server presents, never of another certificate of its chain.
  test("a_pin_matches_the_leaf_only", async () => {
    const ca = readFileSync(join(dir, "ca.crt"), "utf8");
    const srv = server({ ...issued, cert: `${issued.cert}${ca}` });
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      expect(await status(pinnedClient(issued.fingerprint), url)).toBe(200);
      const caPin = fingerprintOf(new X509Certificate(ca).raw);
      expect(codeOf(await rejection(() => pinnedClient(caPin).fetch(url)))).toBe(PIN_MISMATCH);
      const chainPin = fingerprintOf(Buffer.concat([new X509Certificate(issued.cert).raw, new X509Certificate(ca).raw]));
      expect(codeOf(await rejection(() => pinnedClient(chainPin).fetch(url)))).toBe(PIN_MISMATCH);
    } finally {
      srv.stop();
    }
  });

  // A malformed pin fails to build the client; it never falls back to an unpinned one. Only an empty pin means none.
  test("a_malformed_pin_never_becomes_no_pin", async () => {
    const good = selfSigned.fingerprint;
    for (const bad of [":", "::", `${good}0`, good.slice(1), `g${good.slice(1)}`, ` ${good}`, `${good}\n`, `0x${good.slice(2)}`, good.replace(/../, "-0")]) {
      expect([bad, (thrown(() => pinnedClient(bad)) as ProfileError | undefined)?.kind]).toEqual([bad, "fingerprint"]);
      expect([bad, (thrown(() => tlsConfig(bad)) as ProfileError | undefined)?.kind]).toEqual([bad, "fingerprint"]);
    }
    const srv = server();
    try {
      const url = `https://127.0.0.1:${srv.port}/healthz`;
      expect(await status(pinnedClient(good.toUpperCase()), url)).toBe(200);
      // An empty pin is no pin: the platform check, which refuses this self-signed certificate.
      for (const none of ["", null, undefined]) {
        expect(codeOf(await rejection(() => pinnedClient(none).fetch(url)))).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
      }
    } finally {
      srv.stop();
    }
  });
});

// Unpinned verification uses a private PKI trusted by the child process.

/// `name` in the PKI directory, relative to `dir`.
const at = (name: string): string => `pki/${name}`;

/// PKI files for `unpinned_connections_refuse_untrusted_certificates_before_any_byte` under `dir/pki`.
/// The child trusts the root through `NODE_EXTRA_CA_CERTS`; the directory also holds intermediates and leaves.
function buildPki(): Record<string, { cert: string; key: string }> {
  mkdirSync(join(dir, "pki"));
  const text = (name: string): string => readFileSync(join(dir, at(name)), "utf8");
  const write = (name: string, content: string): void => writeFileSync(join(dir, at(name)), content);
  const LEAF = "basicConstraints=CA:FALSE\n";
  const NAMES = "subjectAltName=DNS:localhost,IP:127.0.0.1\n";
  const CA = "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n";
  const root = (name: string): void =>
    openssl(["req", "-x509", ...EC, "-days", "30", "-subj", `/CN=${name}`, "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", at(`${name}.key`), "-out", at(`${name}.crt`)]);
  const request = (name: string, subject: string): void =>
    openssl(["req", "-new", ...EC, "-subj", subject, "-keyout", at(`${name}.key`), "-out", at(`${name}.csr`)]);
  const issue = (name: string, issuer: string, ext: string, subject = "/CN=localhost"): void => {
    request(name, subject);
    write(`${name}.ext`, ext);
    openssl(["x509", "-req", "-in", at(`${name}.csr`), "-CA", at(`${issuer}.crt`), "-CAkey", at(`${issuer}.key`), "-CAcreateserial", "-days", "10", "-extfile", at(`${name}.ext`), "-out", at(`${name}.crt`)]);
  };
  write("index.txt", "");
  write("serial", "1000\n");
  const pki = join(dir, "pki");
  write("ca.cnf", `[ ca ]\ndefault_ca = c\n[ c ]\ndatabase = ${pki}/index.txt\nnew_certs_dir = ${pki}\nserial = ${pki}/serial\ndefault_md = sha256\npolicy = p\nunique_subject = no\n[ p ]\ncommonName = supplied\n`);
  const dated = (name: string, issuer: string, ext: string, start: string, end: string): void => {
    request(name, `/CN=${name}`);
    write(`${name}.ext`, ext);
    openssl(["ca", "-batch", "-notext", "-config", at("ca.cnf"), "-cert", at(`${issuer}.crt`), "-keyfile", at(`${issuer}.key`), "-in", at(`${name}.csr`), "-extfile", at(`${name}.ext`), "-startdate", start, "-enddate", end, "-out", at(`${name}.crt`)]);
  };
  root("root");
  issue("inter", "root", CA, "/CN=inter");
  // Same name as `inter`, another key: the leaf's signature does not verify with it.
  issue("inter2", "root", CA, "/CN=inter");
  issue("good", "inter", `${LEAF}${NAMES}extendedKeyUsage=serverAuth\n`);
  issue("dnsonly", "root", `${LEAF}subjectAltName=DNS:localhost\n`);
  issue("othername", "root", `${LEAF}subjectAltName=DNS:other.example,IP:127.0.0.2\n`);
  issue("clientonly", "root", `${LEAF}${NAMES}extendedKeyUsage=clientAuth\n`);
  openssl(["req", "-x509", ...EC, "-days", "1", "-subj", "/CN=localhost", "-addext", "basicConstraints=critical,CA:FALSE", "-addext", `subjectAltName=DNS:localhost,IP:127.0.0.1`, "-keyout", at("self.key"), "-out", at("self.crt")]);
  root("evil");
  issue("unknown", "evil", `${LEAF}${NAMES}`);
  dated("expired", "root", `${LEAF}${NAMES}`, "20200101000000Z", "20200102000000Z");
  dated("future", "root", `${LEAF}${NAMES}`, "20400101000000Z", "20410101000000Z");
  dated("oldinter", "root", CA, "20200101000000Z", "20200102000000Z");
  issue("underold", "oldinter", `${LEAF}${NAMES}`);
  // `good` with one bit of its signature flipped: same key, same issuer, a signature that does not verify.
  const bytes = Buffer.from(new X509Certificate(text("good.crt")).raw);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 1;
  write("badsig.crt", `-----BEGIN CERTIFICATE-----\n${bytes.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END CERTIFICATE-----\n`);
  const id = (leaf: string, key: string, ...rest: string[]) => ({ cert: [leaf, ...rest].map((name) => text(`${name}.crt`)).join(""), key: text(`${key}.key`) });
  return {
    good: id("good", "good", "inter"),
    nochain: id("good", "good"),
    wronginter: id("good", "good", "inter2"),
    badsig: id("badsig", "good", "inter"),
    dnsonly: id("dnsonly", "dnsonly"),
    othername: id("othername", "othername"),
    clientonly: id("clientonly", "clientonly"),
    self: id("self", "self"),
    unknown: id("unknown", "unknown", "evil"),
    unknownalone: id("unknown", "unknown"),
    expired: id("expired", "expired"),
    future: id("future", "future"),
    underold: id("underold", "underold", "oldinter"),
  };
}

/// A child request or probe and its expected result.
/// A fetch expects status 200 when `code` is null; otherwise it expects an error code.
/// A probe expects the reported certificate.
type VerifyCase = { kind: "fetch"; url: string; code: string | null } | { kind: "probe"; url: string; want: Certificate };

/// The outcome of a case in the child, comparable with what the parent planned.
async function outcome(item: VerifyCase): Promise<unknown> {
  if (item.kind === "probe") return { url: item.url, probe: await probeCertificate(item.url) };
  try {
    return { url: item.url, code: null, status: await status(pinnedClient(), item.url) };
  } catch (error) {
    return { url: item.url, code: codeOf(error) ?? String(error) };
  }
}

function expected(item: VerifyCase): unknown {
  if (item.kind === "probe") return { url: item.url, probe: item.want };
  return item.code === null ? { url: item.url, code: null, status: 200 } : { url: item.url, code: item.code };
}

describe("unpinned verification", () => {
  // Unpinned TLS rejects chains the trusted roots cannot verify, invalid dates, host-name mismatches, and certificates without `serverAuth`.
  // These failures occur during the handshake before the server sees request bytes.
  // In the test, the child trusts the root.
  // The parent counts bytes each server receives.
  test(UNPINNED_TEST, { timeout: 120_000 }, async () => {
    if (CHILD_CASES !== undefined) {
      const cases = JSON.parse(CHILD_CASES) as VerifyCase[];
      const got: unknown[] = [];
      for (const item of cases) got.push(await outcome(item));
      expect(got).toEqual(cases.map(expected));
      return;
    }
    const pki = buildPki();
    const NAME = "ERR_TLS_CERT_ALTNAME_INVALID";
    // [identity, URL host, expected code (null: accepted)]
    const plan: [string, string, string | null][] = [
      ["good", "localhost", null],
      ["good", "127.0.0.1", null],
      ["dnsonly", "127.0.0.1", NAME],
      ["othername", "localhost", NAME],
      ["othername", "127.0.0.1", NAME],
      ["nochain", "localhost", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
      ["wronginter", "localhost", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
      ["badsig", "localhost", "CERT_SIGNATURE_FAILURE"],
      ["self", "localhost", "DEPTH_ZERO_SELF_SIGNED_CERT"],
      ["unknown", "localhost", "SELF_SIGNED_CERT_IN_CHAIN"],
      ["unknownalone", "localhost", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
      ["expired", "localhost", "CERT_HAS_EXPIRED"],
      ["future", "localhost", "CERT_NOT_YET_VALID"],
      ["underold", "localhost", "CERT_HAS_EXPIRED"],
      ["clientonly", "localhost", "INVALID_PURPOSE"],
    ];
    const servers: { received(): number; close(): void }[] = [];
    const probed = await countingServer(pki.good as { cert: string; key: string });
    const refusedProbe = await countingServer(pki.self as { cert: string; key: string });
    try {
      const cases: VerifyCase[] = [];
      for (const [identity, host, wantCode] of plan) {
        const srv = await countingServer(pki[identity] as { cert: string; key: string });
        servers.push(srv);
        cases.push({ kind: "fetch", url: `https://${host}:${srv.port}/healthz`, code: wantCode });
      }
      // A certificate the trusted roots accept is `Trusted`, whatever `/healthz` answers; any other is shown.
      cases.push({ kind: "probe", url: `https://localhost:${probed.port}`, want: { kind: "Trusted" } });
      const selfPin = fingerprintOf(new X509Certificate(pki.self?.cert ?? "").raw);
      cases.push({ kind: "probe", url: `https://localhost:${refusedProbe.port}`, want: { kind: "Untrusted", fingerprint: selfPin } });
      const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", UNPINNED_TEST], {
        env: { ...process.env, OMZ_PROFILE_TLS_CASES: JSON.stringify(cases), NODE_EXTRA_CA_CERTS: join(dir, "pki", "root.crt") },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 100_000,
      });
      const [exit, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(err).toContain("1 pass");
      expect(exit).toBe(0);
      // Not one request byte reached a server whose certificate was refused; every accepted one got the request.
      const bytes = plan.map(([identity, host, want], i) => [identity, host, want === null ? (servers[i]?.received() ?? 0) > 0 : servers[i]?.received()]);
      expect(bytes).toEqual(plan.map(([identity, host, want]) => [identity, host, want === null ? true : 0]));
      expect(probed.received()).toBeGreaterThan(0);
      expect(refusedProbe.received()).toBe(0);
      // In this process the root is not trusted: the same good server is refused.
      const untrusted = await rejection(() => pinnedClient().fetch(`https://localhost:${probed.port}/healthz`));
      expect(codeOf(untrusted)).toBe("UNABLE_TO_GET_ISSUER_CERT_LOCALLY");
    } finally {
      for (const srv of servers) srv.close();
      probed.close();
      refusedProbe.close();
    }
  });
});

describe("requests", () => {
  test("requests_say_who_sends_them", async () => {
    const plain = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => Response.json({ ua: request.headers.get("user-agent"), accept: request.headers.get("accept"), encoding: request.headers.get("accept-encoding") }),
    });
    const srv = server();
    try {
      const want = { ua: `omegastar-zero/${VERSION}`, accept: "*/*", encoding: null };
      expect(await (await pinnedClient().fetch(`http://127.0.0.1:${plain.port}/x`)).json()).toEqual(want);
      expect(await status(pinnedClient(srv.fingerprint), `https://127.0.0.1:${srv.port}/healthz`)).toBe(200);
      expect(srv.seen.map((seen) => seen.headers["user-agent"])).toEqual([`omegastar-zero/${VERSION}`]);
    } finally {
      plain.stop(true);
      srv.stop();
    }
  });

  // Proxmox asks for its gzip bodies undecoded (`decompress: false`, a Bun `fetch` key): the client never
  // decompresses, and the extra key changes nothing.
  test("bodies_arrive_as_sent", async () => {
    const packed = gzipSync(Buffer.from('{"data":1}'));
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: selfSigned.cert, key: selfSigned.key },
      fetch: () => new Response(packed, { headers: { "content-encoding": "gzip", "content-type": "application/json" } }),
    });
    try {
      const client = pinnedClient(selfSigned.fingerprint);
      for (const init of [undefined, { method: "GET", decompress: false } as RequestInit]) {
        const answer = await client.fetch(`https://127.0.0.1:${srv.port}/api2/json/version`, init);
        expect(answer.headers.get("content-encoding")).toBe("gzip");
        expect(Buffer.from(await answer.arrayBuffer())).toEqual(packed);
      }
    } finally {
      srv.stop(true);
    }
  });

  // A 4xx or 5xx answer is no answer (`error_for_status`); the next address is tried.
  test("connect_counts_an_error_status_as_no_answer", async () => {
    const srv = server();
    let failing: Server | undefined;
    try {
      failing = server(selfSigned, { hostname: "127.0.0.2", port: srv.port, status: 503 });
      const connected = await connect(code(["127.0.0.2", "127.0.0.1"], srv.port, srv.fingerprint));
      expect(connected.url).toBe(`https://127.0.0.1:${srv.port}`);
      expect(failing.seen.map((seen) => seen.host)).toEqual(["127.0.0.2"]);
      const error = (await rejection(() => connect(code(["127.0.0.2"], srv.port, srv.fingerprint)))) as ProfileError;
      expect(error.kind).toBe("unreachable");
      expect(error.tried).toStartWith(`https://127.0.0.2:${srv.port} (`);
      expect(error.tried).toContain("503");
    } finally {
      failing?.stop();
      srv.stop();
    }
  });

  test("a_timeout_or_an_abort_cancels_the_request", async () => {
    // A TCP server that never finishes a TLS handshake, then one that sends a head and stalls the body.
    let connections = 0;
    const silent = createTcpServer((socket) => {
      connections += 1;
      socket.on("error", () => undefined);
      // Read the ClientHello, then discard it so the server observes when the connection closes.
      socket.resume();
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const silentPort = (silent.address() as { port: number }).port;
    const stalled = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      tls: { cert: selfSigned.cert, key: selfSigned.key },
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first"));
            },
          }),
        ),
    });
    try {
      const client = pinnedClient(selfSigned.fingerprint);
      const started = Date.now();
      const timedOut = await rejection(() => client.fetch(`https://127.0.0.1:${silentPort}/healthz`, { timeoutMs: 200 }));
      expect((timedOut as Error).name).toBe("TimeoutError");
      expect(Date.now() - started).toBeLessThan(2_000);
      const controller = new AbortController();
      const aborted = client.fetch(`https://127.0.0.1:${silentPort}/healthz`, { signal: controller.signal });
      setTimeout(() => controller.abort(), 50);
      expect(((await rejection(() => aborted)) as Error).name).toBe("AbortError");
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(connections).toBe(2);
      // The time limit covers the body too.
      const answer = await client.fetch(`https://127.0.0.1:${stalled.port}/`, { timeoutMs: 300 });
      expect(answer.status).toBe(200);
      expect(((await rejection(() => answer.text())) as Error).name).toBe("TimeoutError");
      // The probe gives up on a server that never finishes its handshake.
      const probing = (await rejection(() => probeCertificate(`https://127.0.0.1:${silentPort}`))) as ProfileError;
      expect(probing.kind).toBe("unreachable");
      expect(probing.tried).toStartWith(`https://127.0.0.1:${silentPort} (`);
    } finally {
      silent.close();
      stalled.stop(true);
    }
  }, 30_000);
});
