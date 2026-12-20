// Tests of acme.ts: the caches with v0.2.5's files, the event loop around @fishballpkg/acme against a stub ACME
// server that validates TLS-ALPN-01 for real, the ClientHello peek and the acme-tls/1 answer.

import "reflect-metadata";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import * as x509 from "@peculiar/x509";

import { webpkiLeafRefusal } from "../../core/index.ts";
import {
  ACME_TLS_ALPN_NAME,
  type AcmeCache,
  AcmeConfig,
  type AcmeEvent,
  type AcmeResolver,
  type AcmeState,
  DirCache,
  isTlsAlpnChallenge,
  LETS_ENCRYPT_PRODUCTION_DIRECTORY,
  LETS_ENCRYPT_STAGING_DIRECTORY,
  NoCache,
  parseClientHello,
  serveTlsAlpnChallenge,
} from "./acme.ts";
import { createTlsAlpn01Certificate } from "./x509.ts";

const DOMAIN = "work.example.test";

// `rustls-acme` 0.15.4, used by v0.2.5, wrote two files when it issued a certificate for DOMAIN against the stub CA.
// The files hold the account key as ring PKCS#8 DER and the certificate's PEM key, an empty line, and the chain.
const V025_ACCOUNT_KEY = Buffer.from(
  "308187020100301306072a8648ce3d020106082a8648ce3d030107046d306b02010104206cf8805d211074af79d6b0924cb36abac3920f21972b1d0d37893a02957dd86ea14403420004d2b5e01ecef871858d85350f5ed05cb1a359c6b3a120cd318e0768f4a590345015be47ee6254d2fc9ea0859d1711c7d5127005f618099b010fdb1db0b70f5eda",
  "hex",
);
const V025_CERT_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg88zRmA/BHPUq9LU/
YZBfPUL8r+DZ25PdKmTU+v24mk2hRANCAATrFuXG0zMQCHddmpQWyHhMJZ28kF4Q
Ysmd1iVqqrKjUA0dAhxHxQIj0aAMmB2wWfop/RoHe6zbvGBbkPpcXGeK
-----END PRIVATE KEY-----
`;
const V025_CERT_CHAIN = `-----BEGIN CERTIFICATE-----
MIIBOTCB4KADAgECAhA7mlv3qSeVSTO/pIN+l0mOMAoGCCqGSM49BAMCMBkxFzAV
BgNVBAMMDlRlc3QgQUNNRSBSb290MB4XDTI2MTIxOTIxMjc0NVoXDTI3MDMxOTIx
Mjc0NFowADBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOsW5cbTMxAId12alBbI
eEwlnbyQXhBiyZ3WJWqqsqNQDR0CHEfFAiPRoAyYHbBZ+in9Ggd7rNu8YFuQ+lxc
Z4qjIzAhMB8GA1UdEQEB/wQVMBOCEXdvcmsuZXhhbXBsZS50ZXN0MAoGCCqGSM49
BAMCA0gAMEUCIQCjhTIsrZ6IK8N96H7rmqqdOuLHRlze3NC0rnYE3b+u7wIgDXCY
oMYsA6H/zmFGVrbwA5zzilbtCzmu/ht2BYMixjM=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIBZzCCAQygAwIBAgIURvcadhsFmUAk/SyND+jpVFZkdWMwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOVGVzdCBBQ01FIFJvb3QwHhcNMjYxMjE4MjIyNzQzWhcNMjYx
MjI5MjIyNzQzWjAZMRcwFQYDVQQDDA5UZXN0IEFDTUUgUm9vdDBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABEzUvJPAMxh+xbL4xNcXGk5PSZyRglbY0ybmcH+H88Mb
BZafEDRlIkiqjd1B6URHWtL9ESiBtsgGj+9KG2IpIfejMjAwMB0GA1UdDgQWBBRw
CiJti/UbPGoXMRIuwJ/PwQQcjTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMC
A0kAMEYCIQDMVeZHJpDX94BbuCLEzfcK1WvDG6r+LgkN2WyLcHI8PAIhAILgmDLL
zxAS8PatIg7T6aGh1fK6ghearGP1i1xJ08tH
-----END CERTIFICATE-----
`;

/// The bytes of ring's P-256 PKCS#8 around the 32-byte private key: everything but the key and the public point.
function ringPkcs8Frame(der: Uint8Array): string {
  const hex = Buffer.from(der).toString("hex");
  return `${hex.length / 2}:${hex.slice(0, 72)}:${hex.slice(136, 148)}`;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "acme-test-"));
}

function sha256(data: string | Uint8Array): Buffer {
  return crypto.createHash("sha256").update(data).digest();
}

/// RFC 7638 thumbprint of a P-256 key: what an ACME server knows an account by.
function thumbprint(key: crypto.KeyObject | crypto.webcrypto.JsonWebKey): string {
  const jwk = key instanceof crypto.KeyObject ? publicOf(key).export({ format: "jwk" }) : key;
  return sha256(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).toString("base64url");
}

function publicOf(key: crypto.KeyObject): crypto.KeyObject {
  return key.type === "private" ? crypto.createPublicKey(key) : key;
}

function pkcs8Key(der: Uint8Array): crypto.KeyObject {
  return crypto.createPrivateKey({ key: Buffer.from(der), format: "der", type: "pkcs8" });
}

// A test certificate authority

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256 = { name: "ECDSA", hash: "SHA-256" } as const;

interface Ca {
  keys: CryptoKeyPair;
  name: x509.Name;
  pem: string;
}

async function keyPair(algorithm: crypto.webcrypto.EcKeyGenParams = P256): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
}

async function privatePem(keys: CryptoKeyPair): Promise<string> {
  return String(crypto.KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" }));
}

async function makeCa(name = "Test ACME Root"): Promise<Ca> {
  const keys = await keyPair();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: `CN=${name}`,
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 10 * 86_400_000),
    keys,
    signingAlgorithm: ES256,
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true)],
  });
  return { keys, name: cert.subjectName, pem: `${cert.toString("pem")}\n` };
}

/// A certificate for `names` (DNS names or addresses) signed by `ca`.
async function issue(ca: Ca, names: string[], publicKey: CryptoKey | x509.PublicKey, notBefore: number, notAfter: number): Promise<string> {
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: crypto.randomBytes(16).toString("hex").replace(/^[89a-f]/, "1"),
    subject: `CN=${names[0] ?? ""}`,
    issuer: ca.name,
    notBefore: new Date(notBefore),
    notAfter: new Date(notAfter),
    publicKey,
    signingKey: ca.keys.privateKey,
    signingAlgorithm: ES256,
    extensions: [
      new x509.SubjectAlternativeNameExtension(
        names.map((value) => (net.isIP(value) ? { type: "ip" as const, value } : { type: "dns" as const, value })),
        false,
      ),
    ],
  });
  return `${cert.toString("pem")}\n`;
}

interface Served {
  cert: string;
  key: string;
  der: Uint8Array;
}

/// A server certificate for `name` (the CN, and the subjectAltName when `san`) issued by `issuer`, or self-signed
/// without one, with basicConstraints CA:TRUE when `ca`.
async function serverCert(issuer: Ca | undefined, { ca, san, name = "localhost" }: { ca: boolean; san: boolean; name?: string }): Promise<Served> {
  const keys = await keyPair();
  const extensions: x509.Extension[] = [new x509.BasicConstraintsExtension(ca, undefined, true)];
  if (san) extensions.push(new x509.SubjectAlternativeNameExtension([{ type: "dns", value: name }]));
  const fields = {
    serialNumber: crypto.randomBytes(16).toString("hex").replace(/^[89a-f]/, "1"),
    notBefore: new Date(Date.now() - 3_600_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: ES256,
    extensions,
  };
  const cert =
    issuer === undefined
      ? await x509.X509CertificateGenerator.createSelfSigned({ ...fields, name: `CN=${name}`, keys })
      : await x509.X509CertificateGenerator.create({
          ...fields,
          subject: `CN=${name}`,
          issuer: issuer.name,
          publicKey: keys.publicKey,
          signingKey: issuer.keys.privateKey,
        });
  return { cert: `${cert.toString("pem")}\n`, key: await privatePem(keys), der: new Uint8Array(cert.rawData) };
}

async function selfSignedPem(keys: CryptoKeyPair, hash = "SHA-256"): Promise<string> {
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "02",
    name: `CN=${DOMAIN}`,
    notBefore: new Date(Date.now() - 3_600_000),
    notAfter: new Date(Date.now() + 86_400_000),
    keys,
    signingAlgorithm: { name: "ECDSA", hash },
  });
  return `${cert.toString("pem")}\n`;
}

// A stub ACME server

interface Logged {
  method: string;
  path: string;
  userAgent: string | null;
  contentType: string | null;
  protectedJson?: string;
  payload?: string;
}

interface FakeOptions {
  ca: Ca;
  /// Where validation connections go (the server under test's port 443).
  challengePort: () => number;
  /// "html" serves a web page as the directory, "unavailable" a 503 problem.
  directory?: "html" | "unavailable";
  /// Account keys the server already has an account for.
  accounts?: crypto.KeyObject[];
}

interface Fake {
  url: string;
  log: Logged[];
  /// The thumbprint of the key of every newAccount request, in order.
  accountKeys: string[];
  /// The account URL of each account key thumbprint.
  accountUrls: Map<string, string>;
  issued: string[];
  stop(): void;
}

async function startFakeAcme(options: FakeOptions): Promise<Fake> {
  const nonces = new Set<string>();
  const accounts = new Map<string, crypto.KeyObject>();
  const accountUrls = new Map<string, string>();
  const log: Logged[] = [];
  const accountKeys: string[] = [];
  const issued: string[] = [];
  const authzs = new Map<string, { domain: string; token: string; status: string; error?: unknown }>();
  const orders = new Map<string, { authz: string[]; names: string[]; finalized?: string }>();
  let counter = 0;
  let base = "";

  const register = (key: crypto.KeyObject): string => {
    const thumb = thumbprint(key);
    const kid = `${base}/acct/${sha256(thumb).toString("hex").slice(0, 8)}`;
    accounts.set(kid, publicOf(key));
    accountUrls.set(thumb, kid);
    return kid;
  };
  const nonce = (): string => {
    const value = crypto.randomBytes(12).toString("base64url");
    nonces.add(value);
    return value;
  };
  const reply = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: init.status ?? 200,
      headers: { "replay-nonce": nonce(), "content-type": "application/json", ...init.headers },
    });
  const problem = (status: number, type: string, detail: string): Response =>
    reply({ type: `urn:ietf:params:acme:error:${type}`, detail, status }, { status });

  async function validate(id: string, account: string): Promise<void> {
    const authz = authzs.get(id);
    if (authz === undefined) return;
    const key = accounts.get(account);
    const expected = sha256(`${authz.token}.${key === undefined ? "" : thumbprint(key)}`);
    try {
      const socket = tls.connect({
        host: "127.0.0.1",
        port: options.challengePort(),
        servername: authz.domain,
        ALPNProtocols: [ACME_TLS_ALPN_NAME],
        rejectUnauthorized: false,
      });
      const cert = await new Promise<crypto.X509Certificate>((resolve, reject) => {
        socket.once("secureConnect", () => {
          if (socket.alpnProtocol !== ACME_TLS_ALPN_NAME) reject(new Error("no acme-tls/1"));
          else resolve(new crypto.X509Certificate(socket.getPeerCertificate().raw));
        });
        socket.once("error", reject);
        setTimeout(() => reject(new Error("timeout")), 5000);
      });
      socket.destroy();
      // id-pe-acmeIdentifier, critical, OCTET STRING of the SHA-256 of the key authorization (RFC 8737 3).
      const extension = Buffer.concat([Buffer.from("06082b0601050507011f0101ff04220420", "hex"), expected]);
      const ok = cert.subjectAltName === `DNS:${authz.domain}` && Buffer.from(cert.raw).includes(extension);
      authz.status = ok ? "valid" : "invalid";
      if (!ok) authz.error = { type: "urn:ietf:params:acme:error:unauthorized", detail: "wrong key authorization" };
    } catch (error) {
      authz.status = "invalid";
      authz.error = { type: "urn:ietf:params:acme:error:connection", detail: String((error as Error).message) };
    }
  }

  const serverKeys = await keyPair();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: {
      cert: await issue(options.ca, ["127.0.0.1", "localhost"], serverKeys.publicKey, Date.now() - 3_600_000, Date.now() + 86_400_000),
      key: await privatePem(serverKeys),
    },
    async fetch(req) {
      const url = new URL(req.url);
      const entry: Logged = {
        method: req.method,
        path: url.pathname,
        userAgent: req.headers.get("user-agent"),
        contentType: req.headers.get("content-type"),
      };
      log.push(entry);
      if (url.pathname === "/directory") {
        if (options.directory === "html") return new Response("<html><body>not acme</body></html>");
        if (options.directory === "unavailable") return problem(503, "serverInternal", 'try "later"');
        return reply({ newNonce: `${base}/nonce`, newAccount: `${base}/account`, newOrder: `${base}/order`, meta: {} });
      }
      if (url.pathname === "/nonce") return new Response(null, { status: 200, headers: { "replay-nonce": nonce() } });
      if (req.method !== "POST") return problem(405, "malformed", "POST only");

      const jws = (await req.json()) as { protected: string; payload: string; signature: string };
      const protectedJson = Buffer.from(jws.protected, "base64url").toString();
      const header = JSON.parse(protectedJson) as { alg: string; jwk?: crypto.webcrypto.JsonWebKey; kid?: string; nonce: string; url: string };
      entry.protectedJson = protectedJson;
      entry.payload = Buffer.from(jws.payload, "base64url").toString();
      if (header.alg !== "ES256") return problem(400, "badSignatureAlgorithm", header.alg);
      if (!nonces.delete(header.nonce)) return problem(400, "badNonce", "unknown nonce");
      if (header.url !== `${base}${url.pathname}`) return problem(400, "unauthorized", "url mismatch");
      const key = header.jwk ? crypto.createPublicKey({ key: header.jwk, format: "jwk" }) : accounts.get(header.kid ?? "");
      if (key === undefined) return problem(400, "accountDoesNotExist", "no account");
      const signed = Buffer.from(`${jws.protected}.${jws.payload}`);
      const signature = Buffer.from(jws.signature, "base64url");
      if (!crypto.verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature)) {
        return problem(400, "malformed", "bad signature");
      }
      const payload = entry.payload;

      if (url.pathname === "/account") {
        const thumb = thumbprint(key);
        accountKeys.push(thumb);
        const known = accountUrls.get(thumb);
        if (known !== undefined) return reply({ status: "valid" }, { headers: { location: known } });
        const body = JSON.parse(payload) as { onlyReturnExisting?: boolean };
        if (body.onlyReturnExisting === true) return problem(400, "accountDoesNotExist", "no account for this key");
        return reply({ status: "valid", ...body }, { status: 201, headers: { location: register(key) } });
      }
      const account = header.kid ?? "";
      if (url.pathname === "/order") {
        const { identifiers } = JSON.parse(payload) as { identifiers: { type: string; value: string }[] };
        counter += 1;
        const ids = identifiers.map((identifier, i) => {
          const id = `${counter}-${i}`;
          authzs.set(id, { domain: identifier.value, token: crypto.randomBytes(16).toString("base64url"), status: "pending" });
          return id;
        });
        orders.set(String(counter), { authz: ids, names: identifiers.map((i) => i.value) });
        return reply(orderBody(String(counter)), { status: 201, headers: { location: `${base}/order/${counter}` } });
      }
      const [, kind, id = ""] = url.pathname.split("/");
      if (kind === "authz") {
        const authz = authzs.get(id);
        if (authz === undefined) return problem(404, "malformed", "no authz");
        return reply({
          status: authz.status,
          identifier: { type: "dns", value: authz.domain },
          challenges: [
            { type: "http-01", url: `${base}/chall/${id}/http`, token: authz.token, status: "pending" },
            {
              type: "tls-alpn-01",
              url: `${base}/chall/${id}`,
              token: authz.token,
              status: authz.status === "pending" ? "pending" : authz.status,
              ...(authz.error === undefined ? {} : { error: authz.error }),
            },
          ],
        });
      }
      if (kind === "chall") {
        if (payload !== "{}") return problem(400, "malformed", "challenge payload");
        void validate(id, account);
        return reply({ type: "tls-alpn-01", url: `${base}/chall/${id}`, status: "processing" });
      }
      if (kind === "order") return reply(orderBody(id));
      if (kind === "finalize") {
        const order = orders.get(id);
        if (order === undefined) return problem(404, "malformed", "no order");
        const { csr } = JSON.parse(payload) as { csr: string };
        const request = new x509.Pkcs10CertificateRequest(Buffer.from(csr, "base64url"));
        if (!(await request.verify())) return problem(400, "badCSR", "signature");
        const san = request.getExtension("2.5.29.17");
        const names = san === null ? [] : new x509.SubjectAlternativeNameExtension(san.rawData).names.items.map((n) => n.value);
        if (JSON.stringify(names) !== JSON.stringify(order.names)) return problem(400, "badCSR", "names");
        const notBefore = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
        const leaf = await issue(options.ca, order.names, request.publicKey, notBefore, notBefore + 90 * 86_400_000 - 1000);
        order.finalized = `${leaf}${options.ca.pem}`;
        issued.push(order.finalized);
        return reply(orderBody(id));
      }
      if (kind === "cert") {
        const order = orders.get(id);
        return new Response(order?.finalized ?? "", {
          headers: { "replay-nonce": nonce(), "content-type": "application/pem-certificate-chain" },
        });
      }
      return problem(404, "malformed", "unknown");
    },
  });
  base = `https://127.0.0.1:${server.port}`;
  for (const key of options.accounts ?? []) register(key);

  function orderBody(id: string): unknown {
    const order = orders.get(id);
    if (order === undefined) return {};
    const states = order.authz.map((a) => authzs.get(a)?.status);
    const status = order.finalized
      ? "valid"
      : states.includes("invalid")
        ? "invalid"
        : states.every((s) => s === "valid")
          ? "ready"
          : "pending";
    return {
      status,
      expires: "2030-01-01T00:00:00Z",
      identifiers: order.names.map((value) => ({ type: "dns", value })),
      authorizations: order.authz.map((a) => `${base}/authz/${a}`),
      finalize: `${base}/finalize/${id}`,
      ...(order.finalized ? { certificate: `${base}/cert/${id}` } : {}),
    };
  }

  return { url: `${base}/directory`, log, accountKeys, accountUrls, issued, stop: () => void server.stop(true) };
}

/// Acts as the server's port 443 for validation connections.
/// It peeks at each ClientHello and answers `acme-tls/1` with the resolver's challenge certificate.
function startChallengeListener(resolver: () => AcmeResolver | undefined): { port: () => number; close(): void } {
  const server = net.createServer((raw) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const hello = parseClientHello(buffer);
      if (hello === "incomplete") return;
      raw.off("data", onData);
      raw.pause();
      const pair = hello ? resolver()?.resolve(hello.serverName, hello.alpn) : undefined;
      if (hello && isTlsAlpnChallenge(hello.alpn) && pair) serveTlsAlpnChallenge(raw, buffer, pair);
      else raw.destroy();
    };
    raw.on("data", onData);
    raw.on("error", () => raw.destroy());
  });
  server.listen(0, "127.0.0.1");
  return { port: () => (server.address() as net.AddressInfo).port, close: () => void server.close() };
}

/// The next event, failing the test instead of waiting forever.
async function nextEvent(state: AcmeState, ms = 20_000): Promise<AcmeEvent | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no event in time")), ms);
  });
  try {
    return await Promise.race([state.next(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/// The error of an event that must be one.
function errorOf(event: AcmeEvent | undefined): string {
  expect(event?.ok).toBe(false);
  return event !== undefined && !event.ok ? event.error : "";
}

// Caches

describe("DirCache", () => {
  test("names files exactly as rustls-acme 0.15.4 does", () => {
    // rustls-acme: DirCache::store_cert / store_account on these inputs wrote these file names.
    expect(DirCache.cachedCertFileName(["work.example.com"], "https://ca.example.com/directory")).toBe(
      "cached_cert_KzzEKTU3w-YiCksjfEltErf_rzTtJ5Y5m_cAM8OkNoc",
    );
    expect(DirCache.cachedCertFileName(["a.example", "b.example"], LETS_ENCRYPT_PRODUCTION_DIRECTORY)).toBe(
      "cached_cert_YoO1eyIcl6zWhv8RagqkQYmKA5Emh-6-gZ6naS1ytVc",
    );
    expect(DirCache.cachedAccountFileName(["mailto:ops@example.com"], "https://ca.example.com/directory")).toBe(
      "cached_account_LeBGZ8KMjkhw3_3x4pchw22y1UpU6oC-oOjVi4pi97c",
    );
    expect(DirCache.cachedAccountFileName([], LETS_ENCRYPT_PRODUCTION_DIRECTORY)).toBe(
      "cached_account_XnbTFRfs1mQOU8kW7TeI64kk-OHAL_EoQ84DHXSb9D4",
    );
    expect(
      DirCache.cachedAccountFileName(["mailto:a@example.com", "mailto:b@example.com"], "https://ca.example.com/directory"),
    ).toBe("cached_account_YoVWUptfgjLP33NClTgsWcm8UQMDsAhRvtdldSu5QiA");
  });

  test("the hash is SHA-256 over each item and a zero byte, then the directory URL, base64url without padding", () => {
    const url = "https://ca.example.com/directory";
    const hash = crypto
      .createHash("sha256")
      .update(Buffer.concat([Buffer.from("a.example"), Buffer.of(0), Buffer.from("b.example"), Buffer.of(0), Buffer.from(url)]))
      .digest("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    expect(DirCache.cachedCertFileName(["a.example", "b.example"], url)).toBe(`cached_cert_${hash}`);
    expect(DirCache.cachedAccountFileName(["a.example", "b.example"], url)).toBe(`cached_account_${hash}`);
  });

  test("creates its directory, keeps what it stores and reads a missing file as nothing", async () => {
    const root = tempDir();
    try {
      const dir = path.join(root, "nested", "acme");
      const cache = new DirCache(dir);
      const url = "https://ca.example.com/directory";
      expect(await cache.loadCert(["work.example.com"], url)).toBeUndefined();
      expect(await cache.loadAccount(["mailto:ops@example.com"], url)).toBeUndefined();
      expect(fs.existsSync(dir)).toBe(false);
      await cache.storeCert(["work.example.com"], url, new TextEncoder().encode("pem"));
      await cache.storeAccount(["mailto:ops@example.com"], url, Uint8Array.of(1, 2, 3));
      expect(new TextDecoder().decode(await cache.loadCert(["work.example.com"], url))).toBe("pem");
      expect([...((await cache.loadAccount(["mailto:ops@example.com"], url)) ?? [])]).toEqual([1, 2, 3]);
      expect(fs.readdirSync(dir).toSorted()).toEqual([
        "cached_account_LeBGZ8KMjkhw3_3x4pchw22y1UpU6oC-oOjVi4pi97c",
        "cached_cert_KzzEKTU3w-YiCksjfEltErf_rzTtJ5Y5m_cAM8OkNoc",
      ]);
      const mode = fs.statSync(path.join(dir, "cached_cert_KzzEKTU3w-YiCksjfEltErf_rzTtJ5Y5m_cAM8OkNoc")).mode & 0o777;
      expect(mode).toBe(0o666 & ~process.umask());
      expect(await cache.loadCert(["other.example.com"], url)).toBeUndefined();
      expect(await cache.loadCert(["work.example.com"], "https://other/directory")).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("other read errors are errors", async () => {
    const root = tempDir();
    try {
      const file = path.join(root, "file");
      fs.writeFileSync(file, "");
      const cache = new DirCache(file);
      expect(cache.loadCert(["a"], "u")).rejects.toMatchObject({ code: "ENOTDIR" });
      expect(cache.storeCert(["a"], "u", new Uint8Array())).rejects.toMatchObject({ code: "EEXIST" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test("NoCache keeps nothing", async () => {
  const cache = new NoCache();
  await cache.storeCert(["a"], "u", Uint8Array.of(1));
  await cache.storeAccount(["c"], "u", Uint8Array.of(1));
  expect(await cache.loadCert(["a"], "u")).toBeUndefined();
  expect(await cache.loadAccount(["c"], "u")).toBeUndefined();
});

test("the configuration defaults to rustls-acme's and collects contacts in order", async () => {
  const config = new AcmeConfig([DOMAIN]);
  expect(config.directoryUrl).toBe(LETS_ENCRYPT_STAGING_DIRECTORY);
  expect(LETS_ENCRYPT_PRODUCTION_DIRECTORY).toBe("https://acme-v02.api.letsencrypt.org/directory");
  expect(config.contact).toEqual([]);
  expect(config.cacheImpl).toBeInstanceOf(NoCache);
  expect(config.caRoots).toBeUndefined();
  const same = config.directory("https://ca.example/dir").contactPush("mailto:a@example.com").contactPush("mailto:b@example.com");
  expect(same).toBe(config);
  expect(config.directoryUrl).toBe("https://ca.example/dir");
  expect(config.contact).toEqual(["mailto:a@example.com", "mailto:b@example.com"]);
  const ca = await makeCa();
  config.caRoot(`${ca.pem}${ca.pem}`);
  expect(config.caRoots).toEqual([ca.pem, ca.pem]);
  // Without a certificate nothing is trusted (see "no trusted root" below).
  config.caRoot("no certificates");
  expect(config.caRoots).toEqual([]);
});

// TLS

function u16(n: number): Buffer {
  return Buffer.of(n >> 8, n & 0xff);
}

function sniExtension(name: string | Buffer): [number, Buffer] {
  const bytes = Buffer.from(name);
  return [0, Buffer.concat([u16(bytes.length + 3), Buffer.of(0), u16(bytes.length), bytes])];
}

function alpnExtension(protocols: string[]): [number, Buffer] {
  const list = Buffer.concat(protocols.map((p) => Buffer.concat([Buffer.of(p.length), Buffer.from(p)])));
  return [16, Buffer.concat([u16(list.length), list])];
}

/// A ClientHello handshake message with `extensions`, in one record or split into records of `split` bytes.
function clientHello(extensions: [number, Buffer][], split?: number): Buffer {
  const ext = Buffer.concat(extensions.map(([type, data]) => Buffer.concat([u16(type), u16(data.length), data])));
  const body = Buffer.concat([Buffer.of(3, 3), Buffer.alloc(32, 7), Buffer.of(0), u16(2), Buffer.of(0x13, 1), Buffer.of(1, 0), u16(ext.length), ext]);
  const handshake = Buffer.concat([Buffer.of(1, 0, body.length >> 8, body.length & 0xff), body]);
  const size = split ?? handshake.length;
  const records: Buffer[] = [];
  for (let i = 0; i < handshake.length; i += size) {
    const fragment = handshake.subarray(i, i + size);
    records.push(Buffer.concat([Buffer.of(0x16, 3, 1), u16(fragment.length), fragment]));
  }
  return Buffer.concat(records);
}

describe("parseClientHello", () => {
  test("reads the name and protocols of openssl's ClientHello", async () => {
    let captured = Buffer.alloc(0);
    const server = net.createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        captured = Buffer.concat([captured, chunk]);
        if (parseClientHello(captured) !== "incomplete") socket.destroy();
      });
      socket.on("error", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const proc = Bun.spawn(
      ["timeout", "10", "openssl", "s_client", "-connect", `127.0.0.1:${port}`, "-servername", "Work.Example.TEST", "-alpn", "acme-tls/1"],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    await proc.exited;
    server.close();
    expect(parseClientHello(captured)).toEqual({ serverName: "work.example.test", alpn: ["acme-tls/1"] });
    for (const cut of [0, 1, 3, 5, 6, 40, captured.length - 1]) {
      expect(parseClientHello(captured.subarray(0, cut))).toBe("incomplete");
    }
  });

  test("reassembles a ClientHello split over records and reads SNI as rustls does", () => {
    const hello = clientHello([sniExtension("Work.Example.Test"), alpnExtension(["h2", "http/1.1"])]);
    expect(parseClientHello(hello)).toEqual({ serverName: "work.example.test", alpn: ["h2", "http/1.1"] });
    const split = clientHello([sniExtension("a.example"), alpnExtension(["acme-tls/1"])], 10);
    expect(parseClientHello(split)).toEqual({ serverName: "a.example", alpn: ["acme-tls/1"] });
    expect(parseClientHello(split.subarray(0, split.length - 3))).toBe("incomplete");
    expect(parseClientHello(clientHello([]))).toEqual({ alpn: [] });
    expect(parseClientHello(clientHello([sniExtension("203.0.113.7")]))).toEqual({ alpn: [] });
    expect(parseClientHello(clientHello([sniExtension("bad name!")]))).toEqual({ alpn: [], invalidServerName: true });
    expect(parseClientHello(clientHello([sniExtension("123")]))).toEqual({ alpn: [], invalidServerName: true });
  });

  test("is null for what is not a well-formed ClientHello", () => {
    expect(parseClientHello(Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toBeNull();
    expect(parseClientHello(Buffer.of(0x16, 2))).toBeNull();
    expect(parseClientHello(Buffer.of(0x16, 3, 1, 0, 0))).toBeNull();
    expect(parseClientHello(Buffer.of(0x16, 3, 1, 0, 4, 2, 0, 0, 0))).toBeNull();
    expect(parseClientHello(clientHello([sniExtension("a"), sniExtension("b")]))).toBeNull();
    expect(parseClientHello(clientHello([alpnExtension([])]))).toBeNull();
    expect(parseClientHello(clientHello([alpnExtension([""])]))).toBeNull();
  });
});

test("isTlsAlpnChallenge wants exactly acme-tls/1", () => {
  expect(isTlsAlpnChallenge(["acme-tls/1"])).toBe(true);
  expect(isTlsAlpnChallenge([])).toBe(false);
  expect(isTlsAlpnChallenge(["h2"])).toBe(false);
  expect(isTlsAlpnChallenge(["acme-tls/1", "h2"])).toBe(false);
  expect(isTlsAlpnChallenge(["h2", "acme-tls/1"])).toBe(false);
});


test("serveTlsAlpnChallenge answers a validation connection with the challenge certificate", async () => {
  const pair = await createTlsAlpn01Certificate(DOMAIN, new Uint8Array(sha256("key authorization")));
  const der = new crypto.X509Certificate(pair.cert).raw;
  const listener = startChallengeListener(() => ({ resolve: () => pair }));
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const proc = Bun.spawn(
      ["timeout", "10", "openssl", "s_client", "-connect", `127.0.0.1:${listener.port()}`, "-servername", DOMAIN, "-alpn", "acme-tls/1"],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain("ALPN protocol: acme-tls/1");
    const shown = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\n/.exec(out)?.[0] ?? "";
    expect(new crypto.X509Certificate(shown).raw.equals(der)).toBe(true);

    const socket = tls.connect({
      host: "127.0.0.1",
      port: listener.port(),
      servername: DOMAIN,
      ALPNProtocols: [ACME_TLS_ALPN_NAME],
      rejectUnauthorized: false,
    });
    const [alpn, raw] = await new Promise<[string | false | null, Buffer]>((resolve, reject) => {
      socket.once("secureConnect", () => resolve([socket.alpnProtocol, socket.getPeerCertificate().raw]));
      socket.once("error", reject);
    });
    expect(alpn).toBe(ACME_TLS_ALPN_NAME);
    expect(raw.equals(der)).toBe(true);
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  } finally {
    listener.close();
  }
});

// Issuing

/// A cache in memory whose contents tests set directly.
function memoryCache(): AcmeCache & { cert?: Uint8Array; account?: Uint8Array } {
  const cache: AcmeCache & { cert?: Uint8Array; account?: Uint8Array } = {
    loadCert: async () => cache.cert,
    storeCert: async (_d, _u, cert) => {
      cache.cert = cert;
    },
    loadAccount: async () => cache.account,
    storeAccount: async (_c, _u, account) => {
      cache.account = account;
    },
  };
  return cache;
}

/// The path of a logged request, with order, authorization and challenge numbers as N.
function step(entry: Logged): string {
  return `${entry.method} ${entry.path.replace(/\/\d+(-\d+)?$/, "/N")}`;
}

describe("issuing against an ACME server", () => {
  let ca: Ca;
  let fake: Fake;
  let current: AcmeState | undefined;
  let listener: ReturnType<typeof startChallengeListener>;
  const root = tempDir();
  const cacheDir = path.join(root, "acme");
  const contact = "mailto:ops@example.test";

  beforeAll(async () => {
    ca = await makeCa();
    listener = startChallengeListener(() => current?.resolver());
    fake = await startFakeAcme({ ca, challengePort: () => listener.port() });
  });

  afterAll(() => {
    current?.stop();
    fake.stop();
    listener.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function state(cache: AcmeCache = new DirCache(cacheDir), on: Fake = fake): AcmeState {
    current?.stop();
    current = new AcmeConfig([DOMAIN]).directory(on.url).contactPush(contact).caRoot(ca.pem).cache(cache).state();
    return current;
  }

  test("creates the account, orders, answers the challenge, finalizes and stores the certificate", async () => {
    const acme = state();
    expect(acme.resolver().resolve(DOMAIN, ["h2"])).toBeUndefined();
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "AccountCacheStore" });
    // The account key file has ring's PKCS#8 layout, as v0.2.5 wrote and reads it, and is the account's key.
    const accountFile = new Uint8Array(fs.readFileSync(path.join(cacheDir, DirCache.cachedAccountFileName([contact], fake.url))));
    expect(ringPkcs8Frame(accountFile)).toBe(ringPkcs8Frame(V025_ACCOUNT_KEY));
    expect(thumbprint(pkcs8Key(accountFile))).toBe(fake.accountKeys[0] ?? "");

    expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedNewCert" });
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "CertCacheStore" });

    // The certificate file: the key's PEM, an empty line, the chain as the server sent it (v0.2.5's layout).
    const stored = fs.readFileSync(path.join(cacheDir, DirCache.cachedCertFileName([DOMAIN], fake.url)), "utf8");
    const chain = fake.issued[0] ?? "";
    expect(stored.endsWith(`-----END PRIVATE KEY-----\n\n${chain}`)).toBe(true);
    const blocks = x509.PemConverter.decodeWithHeaders(stored);
    expect(blocks.map((b) => b.type)).toEqual(["PRIVATE KEY", "CERTIFICATE", "CERTIFICATE"]);
    const keyDer = new Uint8Array(blocks[0]?.rawData ?? new ArrayBuffer(0));
    expect(ringPkcs8Frame(keyDer)).toBe(ringPkcs8Frame(V025_ACCOUNT_KEY));
    expect(stored).toBe(`${String(pkcs8Key(keyDer).export({ type: "pkcs8", format: "pem" }))}\n${chain}`);

    const served = acme.resolver().resolve(DOMAIN, ["h2", "http/1.1"]);
    expect(served?.cert).toBe(chain);
    const leaf = new crypto.X509Certificate(served?.cert ?? "");
    expect(leaf.checkPrivateKey(crypto.createPrivateKey(served?.key ?? ""))).toBe(true);
    expect(leaf.subjectAltName).toBe(`DNS:${DOMAIN}`);
    expect(acme.resolver().resolve(DOMAIN, ["acme-tls/1"])).toBeUndefined();

    // What the server saw: every POST signed (the stub checks), one challenge answered, one CSR, the chain fetched last.
    const steps = fake.log.map(step);
    expect(steps[0]).toBe("GET /directory");
    expect(steps.at(-1)).toBe("POST /cert/N");
    expect(steps.filter((s) => s === "POST /chall/N")).toHaveLength(1);
    expect(steps.filter((s) => s === "POST /finalize/N")).toHaveLength(1);
    const posts = fake.log.filter((l) => l.method === "POST");
    expect(JSON.parse(posts[0]?.payload ?? "")).toEqual({ termsOfServiceAgreed: true, contact: [contact] });
    expect(JSON.parse(posts[0]?.protectedJson ?? "").jwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(JSON.parse(posts[1]?.protectedJson ?? "").kid).toBe(fake.accountUrls.get(fake.accountKeys[0] ?? ""));
    expect(fake.log.find((l) => l.path.startsWith("/chall/"))?.payload).toBe("{}");
    for (const entry of fake.log) {
      expect(entry.userAgent).toBeTruthy();
      if (entry.method === "POST") expect(entry.contentType).toBe("application/jose+json");
    }
  }, 30_000);

  test("a cached certificate is deployed at once and renewed two thirds into its validity", async () => {
    const acme = state();
    const before = fake.log.length;
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedCachedCert" });
    expect(acme.resolver().resolve(DOMAIN, [])?.cert).toBe(fake.issued[0]);
    // The next event waits for the renewal (about 60 days away): stopping ends it at once.
    const pending = acme.next();
    await new Promise((resolve) => setTimeout(resolve, 100));
    acme.stop();
    expect(await pending).toBeUndefined();
    expect(await acme.next()).toBeUndefined();
    expect(fake.log.length).toBe(before);
  });

  test("the cached account signs in again", async () => {
    fs.rmSync(path.join(cacheDir, DirCache.cachedCertFileName([DOMAIN], fake.url)));
    const before = fake.log.length;
    const acme = state();
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedNewCert" });
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "CertCacheStore" });
    expect(fake.accountKeys).toHaveLength(2);
    expect(fake.accountKeys[1]).toBe(fake.accountKeys[0]);
    const signIn = fake.log.slice(before).find((l) => l.path === "/account");
    expect(JSON.parse(signIn?.payload ?? "")).toEqual({ onlyReturnExisting: true });
    expect(acme.resolver().resolve(DOMAIN, [])?.cert).toBe(fake.issued[1]);
  }, 30_000);

  test("a v0.2.5 account key signs in to the account v0.2.5 made", async () => {
    const v025 = pkcs8Key(V025_ACCOUNT_KEY);
    const server = await startFakeAcme({ ca, challengePort: () => listener.port(), accounts: [v025] });
    try {
      const memory = memoryCache();
      memory.account = V025_ACCOUNT_KEY;
      const acme = state(memory, server);
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedNewCert" });
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "CertCacheStore" });
      expect(server.accountKeys).toEqual([thumbprint(v025)]);
      const accountUrl = server.accountUrls.get(thumbprint(v025));
      const signed = server.log.filter((l) => l.method === "POST" && l.path !== "/account");
      expect(signed.length).toBeGreaterThan(0);
      for (const entry of signed) expect(JSON.parse(entry.protectedJson ?? "").kid).toBe(accountUrl);
      expect(memory.account).toBe(V025_ACCOUNT_KEY);
      expect(server.issued).toHaveLength(1);
    } finally {
      current?.stop();
      server.stop();
    }
  }, 30_000);

  test("a cached key the server has no account for gets a new account and key", async () => {
    const memory = memoryCache();
    const unknown = new Uint8Array(await crypto.subtle.exportKey("pkcs8", (await keyPair()).privateKey));
    memory.account = unknown;
    const before = fake.accountKeys.length;
    const acme = state(memory);
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "AccountCacheStore" });
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedNewCert" });
    const stored = memory.account ?? new Uint8Array();
    expect(Buffer.from(stored).equals(Buffer.from(unknown))).toBe(false);
    expect(fake.accountKeys.slice(before)).toEqual([thumbprint(pkcs8Key(unknown)), thumbprint(pkcs8Key(stored))]);
    acme.stop();
  }, 30_000);

  test("an account key the cache holds but that cannot be read fails the order before any request", async () => {
    const memory = memoryCache();
    memory.account = new TextEncoder().encode("account");
    const before = fake.log.length;
    const acme = state(memory);
    expect(errorOf(await nextEvent(acme))).toStartWith("order: ");
    expect(fake.log.length).toBe(before);
    acme.stop();
  });

  test("a failed validation fails the order with the challenge's problem", async () => {
    const elsewhere = await startFakeAcme({ ca, challengePort: () => 1 });
    try {
      const acme = state(memoryCache(), elsewhere);
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "AccountCacheStore" });
      expect(errorOf(await nextEvent(acme))).toMatch(
        /^order: authorization for work\.example\.test is invalid: urn:ietf:params:acme:error:connection: .+/,
      );
      expect(acme.resolver().resolve(DOMAIN, ["acme-tls/1"])).toBeUndefined();
      expect(elsewhere.issued).toHaveLength(0);
      acme.stop();
    } finally {
      elsewhere.stop();
    }
  }, 30_000);
});

describe("v0.2.5 certificate files", () => {
  test("a file rustls-acme wrote is deployed with its key, chain and validity", async () => {
    const memory = memoryCache();
    memory.cert = new TextEncoder().encode(`${V025_CERT_KEY}\n${V025_CERT_CHAIN}`);
    const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").cache(memory).state();
    try {
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedCachedCert" });
      const served = acme.resolver().resolve(DOMAIN, []);
      expect(served).toEqual({ cert: V025_CERT_CHAIN, key: V025_CERT_KEY });
      const leaf = new crypto.X509Certificate(served?.cert ?? "");
      expect(leaf.checkPrivateKey(crypto.createPrivateKey(served?.key ?? ""))).toBe(true);
      expect(() => tls.createSecureContext(served)).not.toThrow();
      // Renewal is due two thirds into 2026-12-19T21:27:45Z .. 2027-03-19T21:27:44Z: until then nothing happens.
      const due = Date.parse("2027-02-17T21:27:44.667Z");
      if (Date.now() < due) {
        const pending = acme.next();
        let settled = false;
        void pending.then(() => (settled = true));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(settled).toBe(false);
      }
    } finally {
      acme.stop();
    }
  });

  test("a certificate past two thirds of its validity is renewed at once", async () => {
    const ca = await makeCa();
    const keys = await keyPair();
    const now = Date.now();
    const leaf = await issue(ca, [DOMAIN], keys.publicKey, now - 70 * 86_400_000, now + 20 * 86_400_000);
    const memory = memoryCache();
    memory.cert = new TextEncoder().encode(`${await privatePem(keys)}\n${leaf}${ca.pem}`);
    const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").cache(memory).state();
    try {
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedCachedCert" });
      expect(errorOf(await nextEvent(acme, 5000))).toStartWith("order: ");
    } finally {
      acme.stop();
    }
  });
});

// Failures

describe("failures become error events", () => {
  test("an unreachable server, then a retry after the backoff", async () => {
    const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").state();
    try {
      const first = errorOf(await nextEvent(acme));
      expect(first).toStartWith("order: ");
      const started = performance.now();
      expect(errorOf(await nextEvent(acme))).toBe(first);
      expect(performance.now() - started).toBeGreaterThanOrEqual(950);
    } finally {
      acme.stop();
    }
  }, 15_000);

  test("a directory that is no JSON, and one that answers 503", async () => {
    const ca = await makeCa();
    for (const mode of ["html", "unavailable"] as const) {
      const fake = await startFakeAcme({ ca, challengePort: () => 1, directory: mode });
      const acme = new AcmeConfig([DOMAIN]).directory(fake.url).caRoot(ca.pem).state();
      try {
        const error = errorOf(await nextEvent(acme));
        if (mode === "html") expect(error).toStartWith("order: ");
        else expect(error).toBe(`order: ${fake.url} answered no ACME directory: try "later"`);
        expect(fake.log.map(step)).toEqual(["GET /directory"]);
        expect(fake.issued).toHaveLength(0);
      } finally {
        acme.stop();
        fake.stop();
      }
    }
  });

  test("a server whose certificate is not from the trusted root gets no request", async () => {
    const fake = await startFakeAcme({ ca: await makeCa(), challengePort: () => 1 });
    const acme = new AcmeConfig([DOMAIN]).directory(fake.url).caRoot((await makeCa("Other Root")).pem).state();
    try {
      expect(errorOf(await nextEvent(acme))).toStartWith("order: ");
      expect(fake.log).toEqual([]);
    } finally {
      acme.stop();
      fake.stop();
    }
  });

  test("a CA certificate as the server's own is refused before any request byte", async () => {
    const root = await makeCa();
    // The same server with a certificate for localhost gets the request, so the count sees one.
    const proper = await firstEventFrom(await serverCert(root, { ca: false, san: true }), root.pem);
    expect(proper.error).toMatch(/^order: https:\/\/localhost:\d+\/directory answered no ACME directory$/);
    expect(proper.bytes).toBeGreaterThan(0);
    // A CA certificate for localhost issued by the trusted root, and one that is itself the trusted root.
    const issued = await serverCert(root, { ca: true, san: true });
    const selfSigned = await serverCert(undefined, { ca: true, san: true });
    for (const [served, trusted] of [
      [issued, root.pem],
      [selfSigned, selfSigned.cert],
    ] as const) {
      const refusal = webpkiLeafRefusal(served.der);
      expect(refusal?.code).toBe("ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
      expect(await firstEventFrom(served, trusted)).toEqual({ error: `order: ${refusal?.message}`, handshakes: 1, bytes: 0, cached: false });
    }
  });

  test("a certificate without subjectAltName is refused before any request byte", async () => {
    // Its CN names the host, which the name check alone accepts; webpki wants the name in subjectAltName.
    const root = await makeCa();
    const served = await serverCert(root, { ca: false, san: false });
    const refusal = webpkiLeafRefusal(served.der);
    expect(refusal?.code).toBe("ERR_TLS_CERT_NO_SUBJECT_ALT_NAME");
    expect(await firstEventFrom(served, root.pem)).toEqual({ error: `order: ${refusal?.message}`, handshakes: 1, bytes: 0, cached: false });
  });

  test("a certificate for another name is refused before any request byte", async () => {
    // The state's own identity check replaces the runtime's, so it checks the name too.
    const root = await makeCa();
    const result = await firstEventFrom(await serverCert(root, { ca: false, san: true, name: "other.example" }), root.pem);
    expect(result).toMatchObject({ handshakes: 1, bytes: 0, cached: false });
    expect(result.error).toStartWith("order: Hostname/IP does not match certificate's altnames: Host: localhost. ");
  });

  test("no trusted root: nothing is trusted and no request is made", async () => {
    const ca = await makeCa();
    const fake = await startFakeAcme({ ca, challengePort: () => 1 });
    const acme = new AcmeConfig([DOMAIN]).directory(fake.url).caRoot("no certificates").state();
    try {
      expect(await nextEvent(acme)).toEqual({ ok: false, error: "order: no root certificate is trusted for the ACME server" });
      expect(fake.log).toEqual([]);
    } finally {
      acme.stop();
      fake.stop();
    }
  });

  test("cached certificates that do not parse", async () => {
    const keys = await keyPair();
    const key = await privatePem(keys);
    const cert = await selfSignedPem(keys);
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    const cases: [string, string | RegExp][] = [
      ["garbage", "cached cert parse: expected 2 or more pem, got: 0"],
      [cert, "cached cert parse: expected 2 or more pem, got: 1"],
      ["-----BEGIN X-----\n*\n-----END X-----\n", "cached cert parse: expected 2 or more pem, got: 0"],
      // The reasons below are the runtime's and the library's.
      [`-----BEGIN PRIVATE KEY-----\nAQI=\n-----END PRIVATE KEY-----\n${cert}`, /^cached cert parse: ./],
      [`${String(rsa)}${cert}`, "cached cert parse: unsupported private key type"],
      [`${key}-----BEGIN CERTIFICATE-----\nAQI=\n-----END CERTIFICATE-----\n`, /^cached cert parse: ./],
    ];
    for (const [pem, error] of cases) {
      const memory = memoryCache();
      memory.cert = new TextEncoder().encode(pem);
      const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").cache(memory).state();
      const text = errorOf(await nextEvent(acme));
      if (typeof error === "string") expect(text).toBe(error);
      else expect(text).toMatch(error);
      acme.stop();
    }
    // A P-384 key is fine too, as rustls's any_ecdsa_type takes it.
    const p384 = await keyPair({ name: "ECDSA", namedCurve: "P-384" });
    const memory = memoryCache();
    memory.cert = new TextEncoder().encode(`${await privatePem(p384)}\n${await selfSignedPem(p384, "SHA-384")}`);
    const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").cache(memory).state();
    expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedCachedCert" });
    acme.stop();
  });

  test("cache errors carry the OS error text", async () => {
    const root = tempDir();
    const ca = await makeCa();
    const listener = startChallengeListener(() => acme.resolver());
    const fake = await startFakeAcme({ ca, challengePort: () => listener.port() });
    const file = path.join(root, "file");
    fs.writeFileSync(file, "");
    const acme = new AcmeConfig([DOMAIN]).directory(fake.url).caRoot(ca.pem).cache(new DirCache(file)).state();
    try {
      // The OS error's code, in the runtime's words.
      expect(errorOf(await nextEvent(acme))).toStartWith("cert cache load: ENOTDIR: ");
      expect(errorOf(await nextEvent(acme))).toStartWith("account cache load: ENOTDIR: ");
      expect(errorOf(await nextEvent(acme))).toStartWith("account cache store: EEXIST: ");
      expect(await nextEvent(acme)).toEqual({ ok: true, event: "DeployedNewCert" });
      expect(errorOf(await nextEvent(acme))).toStartWith("cert cache store: EEXIST: ");
    } finally {
      acme.stop();
      fake.stop();
      listener.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("stopping cancels a request in flight", async () => {
    const sockets: net.Socket[] = [];
    let closed = 0;
    const silent = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("close", () => (closed += 1));
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const port = (silent.address() as net.AddressInfo).port;
    const acme = new AcmeConfig([DOMAIN]).directory(`http://127.0.0.1:${port}/directory`).state();
    try {
      const pending = acme.next();
      await waitFor(() => sockets.length > 0);
      expect(sockets.length).toBe(1);
      acme.stop();
      expect(await pending).toBeUndefined();
      await waitFor(() => closed > 0);
      expect(closed).toBe(1);
    } finally {
      silent.close();
      for (const socket of sockets) socket.destroy();
    }
  });
});

/// Runs an ACME state against a TLS server presenting `served`, with `root` as the trusted CA.
/// Reports the error from its first event, completed handshakes, bytes received after each handshake,
/// and whether the state wrote its cache. The server answers requests with `{}`.
async function firstEventFrom(
  served: Served,
  root: string,
): Promise<{ error: string; handshakes: number; bytes: number; cached: boolean }> {
  let handshakes = 0;
  let bytes = 0;
  const server = tls.createServer({ cert: served.cert, key: served.key }, (socket) => {
    handshakes += 1;
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (!socket.writableEnded) socket.end("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}");
    });
    socket.on("error", () => socket.destroy());
  });
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const dir = tempDir();
  const cacheDir = path.join(dir, "acme");
  const acme = new AcmeConfig([DOMAIN])
    .directory(`https://localhost:${port}/directory`)
    .contactPush("mailto:ops@example.test")
    .caRoot(root)
    .cache(new DirCache(cacheDir))
    .state();
  try {
    const error = errorOf(await nextEvent(acme));
    // Leaves time for bytes a client might still have in flight after it gave up.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { error, handshakes, bytes, cached: fs.existsSync(cacheDir) };
  } finally {
    acme.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/// Polls `done` every 20 ms for up to 2 s.
async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("requests outside an ACME state keep the platform's roots and no signal", async () => {
  // The state wraps the global fetch for its own requests only.
  const acme = new AcmeConfig([DOMAIN]).directory("https://127.0.0.1:1/directory").caRoot("no certificates").state();
  expect(errorOf(await nextEvent(acme))).toBe("order: no root certificate is trusted for the ACME server");
  acme.stop();
  const plain = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("plain") });
  try {
    expect(await (await fetch(`http://127.0.0.1:${plain.port}/`)).text()).toBe("plain");
  } finally {
    void plain.stop(true);
  }
});

test("the resolver answers acme-tls/1 only with the challenge for that name", () => {
  const acme = new AcmeConfig([DOMAIN]).state();
  const resolver = acme.resolver();
  expect(resolver.resolve(undefined, ["acme-tls/1"])).toBeUndefined();
  expect(resolver.resolve(DOMAIN, ["acme-tls/1"])).toBeUndefined();
  expect(resolver.resolve(DOMAIN, [])).toBeUndefined();
  acme.stop();
});
