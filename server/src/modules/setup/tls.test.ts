//
// The Rust tests used in-memory rustls handshakes against the server's `ServerConfig`. The client pinned a fingerprint.
// The `handshake` helper checks that the resolver selects a certificate for the hello. It also checks that the key
// belongs to the certificate and that the leaf matches the pin.
// rustls rejects the handshake when no certificate is selected.
// For non-TLS-ALPN-01 hellos, the helper runs a real TLS handshake against a Bun listener built from `sniTable()`.
// The listener must present the same certificate.

import { afterEach, describe, expect, test } from "bun:test";
import { createECDH, createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import fs from "node:fs";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect } from "node:tls";

import { Acme, Config, nowTimestamp, parseIpAddr, timestampFromMicros, timestampMicros } from "../../core/index.ts";
import { AcmeConfig, type AcmeResolver, DirCache, isTlsAlpnChallenge, type KeyPair, NoCache } from "./acme.ts";
import { SetupError } from "./error.ts";
import {
  CertInfo,
  type CertStatus,
  contactUri,
  createOrLoad,
  createRotatedPinned,
  fingerprint,
  Issuer,
  load,
  loadCustom,
  names,
  parseCustom,
  removeCustom,
  rootClient,
  Seen,
  type ServerTlsConfig,
  saveCustom,
  toRfc3339,
  Watched,
} from "./tls.ts";
import { certificateParams, certificatePem, createSelfSigned, EcKey } from "./x509.ts";

const dirs: string[] = [];

function tempdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omz-tls-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function contains(der: Uint8Array, needle: Uint8Array): boolean {
  return Buffer.from(der).indexOf(Buffer.from(needle)) !== -1;
}

function config(dir: string): Config {
  const made = Config.default();
  made.dataDir = dir;
  return made;
}

function ip(text: string): string {
  const parsed = parseIpAddr(text);
  if (parsed === null) throw new Error(`not an address: ${text}`);
  return parsed;
}

function leaf(dir: string): Uint8Array {
  return new Uint8Array(new X509Certificate(fs.readFileSync(path.join(dir, "tls/cert.pem"))).raw);
}

function sha256Hex(der: Uint8Array): string {
  return createHash("sha256").update(der).digest("hex");
}

/// A certificate and key in PEM for `names`, valid until `year` (rcgen 0.14's `CertificateParams::new`,
/// `KeyPair::generate` and `self_signed`).
async function pemPair(subject: string[], year: number): Promise<[string, string]> {
  const params = certificateParams(subject);
  params.notBefore = Date.UTC(2020, 0, 1);
  params.notAfter = Date.UTC(year, 0, 1);
  const key = EcKey.generate("P-384");
  return [certificatePem(await createSelfSigned(params, key, "0.14")), key.pem()];
}

function sha(pem: string): string {
  return sha256Hex(new Uint8Array(new X509Certificate(pem).raw));
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/// The certificate a Bun TLS listener serving `server.resolver.sniTable()` shows a client asking for `sni`
/// (no SNI for an address, as rustls clients do), as its fingerprint.
async function served(server: ServerTlsConfig, sni: string): Promise<string | undefined> {
  const table = server.resolver.sniTable();
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: [
      { cert: table.fallback.cert, key: table.fallback.key },
      ...table.names.map((entry) => ({ serverName: entry.serverName, cert: entry.cert, key: entry.key })),
    ],
    fetch: () => new Response("ok"),
  });
  try {
    return await new Promise<string | undefined>((resolve) => {
      const socket = connect(
        {
          host: "127.0.0.1",
          port: listener.port ?? 0,
          rejectUnauthorized: false,
          ...(parseIpAddr(sni) === null ? { servername: sni } : {}),
        },
        () => {
          const raw = socket.getPeerCertificate().raw;
          socket.destroy();
          resolve(sha256Hex(new Uint8Array(raw)));
        },
      );
      socket.setTimeout(5000, () => {
        socket.destroy();
        resolve(undefined);
      });
      socket.on("error", () => resolve(undefined));
    });
  } finally {
    await listener.stop(true);
  }
}

/// True only when the server shows the certificate with `fingerprint` to a client asking for `sni` with `alpn`.
async function handshake(
  server: ServerTlsConfig,
  pin: string,
  sni: string,
  alpn: readonly string[],
): Promise<boolean> {
  const name = parseIpAddr(sni) === null ? sni : undefined;
  const pair = server.resolver.resolve(name, alpn);
  if (pair === undefined) return false;
  const cert = new X509Certificate(pair.cert);
  if (!cert.checkPrivateKey(createPrivateKey(pair.key))) return false;
  const shown = sha256Hex(new Uint8Array(cert.raw));
  if (!isTlsAlpnChallenge(alpn)) {
    expect(await served(server, sni)).toBe(shown);
    expect(server.fallback).toEqual(server.resolver.ownKey());
  }
  return shown === pin;
}

/// Stands in for the ACME authority once it has issued a certificate.
function issued(key: KeyPair): AcmeResolver {
  return { resolve: () => key };
}

/// The code and field of the upload's refusal.
function code(certPem: string, keyPem: string): [string, string] {
  try {
    parseCustom(certPem, keyPem);
  } catch (error) {
    if (error instanceof SetupError && error.variant.kind === "Field") {
      return [error.variant.code, error.variant.field];
    }
    throw error;
  }
  throw new Error("accepted");
}

async function setupErrorKind(run: () => unknown): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SetupError) return error.variant.kind;
    throw error;
  }
  return undefined;
}

describe("tls", () => {
  test("addresses in certificates read as Rust prints them", async () => {
    const [cert] = await pemPair(["192.0.2.1", "::1", "::ffff:1.2.3.4", "2001:db8:0:0:1:0:0:1", "Work.Example.com"], 2090);
    const info = CertInfo.parse("custom", new Uint8Array(new X509Certificate(cert).raw));
    expect(info.names).toEqual(["192.0.2.1", "::1", "::ffff:1.2.3.4", "2001:db8::1:0:0:1", "work.example.com"]);
  });

  test("the ACME cache keeps what it stores and notes each certificate", async () => {
    const dir = tempdir();
    const seen = new Seen();
    const cache = new Watched(new DirCache(dir), seen);
    const url = "https://ca.example.com/directory";
    const domains = ["work.example.com"];
    expect(await cache.loadCert(domains, url)).toBeUndefined();
    const [cert, key] = await pemPair(["work.example.com"], 2090);
    const pem = `${key}${cert}`;
    await cache.storeCert(domains, url, bytes(pem));
    const noted = (): string[] | undefined => {
      const covered = seen.issued?.names;
      seen.issued = undefined;
      return covered;
    };
    const work = ["work.example.com"];
    expect(noted()).toEqual(work);
    const loaded = await cache.loadCert(domains, url);
    expect(loaded).toEqual(bytes(pem));
    expect(noted()).toEqual(work);
    const contact = ["mailto:ops@example.com"];
    expect(await cache.loadAccount(contact, url)).toBeUndefined();
    await cache.storeAccount(contact, url, bytes("account"));
    const account = await cache.loadAccount(contact, url);
    expect(account).toEqual(bytes("account"));
  });

  test("dropping an issuer stops its task", async () => {
    const task = new AbortController();
    const gone = new Promise<void>((resolve) => task.signal.addEventListener("abort", () => resolve()));
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([]));
    const issuer = new Issuer(issued(tls.resolver().ownKey()), new Seen(), task);
    issuer.drop();
    const ended = await Promise.race([gone.then(() => true), Bun.sleep(5000).then(() => false)]);
    expect(ended).toBe(true);
  });

  test("removing the uploaded certificate reports what it cannot delete", () => {
    const dir = tempdir();
    fs.mkdirSync(path.join(dir, "tls/custom-cert.pem"), { recursive: true });
    expect(() => removeCustom(dir)).toThrow(SetupError);
  });

  test("the ACME contact is a mailto URI however it is written", () => {
    expect(contactUri("ops@example.com")).toBe("mailto:ops@example.com");
    expect(contactUri(" mailto:ops@example.com ")).toBe("mailto:ops@example.com");
  });

  test("names cover addresses and loopback but not the domain", () => {
    expect(names([ip("203.0.113.7"), ip("127.0.0.1")])).toEqual(["127.0.0.1", "203.0.113.7", "localhost"]);
    expect(names([])).toEqual(["127.0.0.1", "localhost"]);
  });

  test("the pair is kept when addresses come and go", async () => {
    const dir = tempdir();
    const firstNames = names([ip("203.0.113.7"), ip("10.0.0.5")]);
    const first = await createOrLoad(config(dir), firstNames);
    const again = await createOrLoad(config(dir), firstNames);
    expect(first.fingerprint()).toBe(again.fingerprint());
    expect(fingerprint(config(dir))).toBe(first.fingerprint());
    expect(first.fingerprint()).toBe(sha256Hex(leaf(dir)));
    expect(contains(leaf(dir), Uint8Array.of(203, 0, 113, 7))).toBe(true);
    expect(contains(leaf(dir), Uint8Array.of(10, 0, 0, 5))).toBe(true);
    expect(contains(leaf(dir), bytes("localhost"))).toBe(true);
    const mode = fs.statSync(path.join(dir, "tls/key.pem")).mode;
    expect(mode & 0o777).toBe(0o600);
    const info = first.resolver().ownInfo();
    expect(info.source).toBe("self_signed");
    expect(info.issuer).toBe("rcgen self signed cert");
    expect(info.names).toEqual(["10.0.0.5", "127.0.0.1", "203.0.113.7", "localhost"]);

    const added = names([ip("203.0.113.7"), ip("10.0.0.5"), ip("10.251.5.1")]);
    let kept = await createOrLoad(config(dir), added);
    expect(kept.fingerprint()).toBe(first.fingerprint());
    expect(contains(leaf(dir), Uint8Array.of(10, 251, 5, 1))).toBe(false);

    const moved = names([ip("198.51.100.9")]);
    kept = await createOrLoad(config(dir), moved);
    expect(load(config(dir)).fingerprint()).toBe(first.fingerprint());
    expect(kept.fingerprint()).toBe(first.fingerprint());
    expect(kept.resolver().ownInfo().names).toEqual(info.names);
  });

  test("a missing key makes a new pair", async () => {
    const dir = tempdir();
    const first = await createOrLoad(config(dir), names([]));
    fs.rmSync(path.join(dir, "tls/key.pem"));
    expect(await setupErrorKind(() => load(config(dir)))).toBe("Pem");
    const made = await createOrLoad(config(dir), names([]));
    expect(made.fingerprint()).not.toBe(first.fingerprint());
    expect(fingerprint(config(dir))).toBe(made.fingerprint());
  });

  test("rotating makes a new pinned pair and serves it at once", async () => {
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([]));
    const server = tls.serverConfig();
    const old = tls.fingerprint();
    expect(await handshake(server, old, "127.0.0.1", [])).toBe(true);

    const wanted = names([ip("198.51.100.9")]);
    await createRotatedPinned(config(dir), tls, wanted);
    const fresh = tls.fingerprint();
    expect(fresh).not.toBe(old);
    expect(fingerprint(config(dir))).toBe(fresh);
    expect(fresh).toBe(sha256Hex(leaf(dir)));
    expect(tls.resolver().ownInfo().names).toEqual(wanted);
    expect(await handshake(server, fresh, "127.0.0.1", [])).toBe(true);
    expect(await handshake(server, old, "127.0.0.1", [])).toBe(false);

    const restarted = await createOrLoad(config(dir), names([]));
    expect(restarted.fingerprint()).toBe(fresh);
  });

  test("a configured pinned certificate is not rotated", async () => {
    const generated = tempdir();
    await createOrLoad(config(generated), names([]));
    const elsewhere = tempdir();
    const configured = config(elsewhere);
    configured.tlsCert = path.join(generated, "tls/cert.pem");
    configured.tlsKey = path.join(generated, "tls/key.pem");
    const tls = await createOrLoad(configured, names([]));
    const before = tls.fingerprint();
    expect(await setupErrorKind(() => createRotatedPinned(configured, tls, names([])))).toBe("PinnedConfigured");
    expect(tls.fingerprint()).toBe(before);
    expect(fs.existsSync(path.join(elsewhere, "tls"))).toBe(false);
  });

  test("tls_cert without tls_key leaves the generated pair to rotate", async () => {
    const dir = tempdir();
    const configured = config(dir);
    configured.tlsCert = path.join(dir, "unused.pem");
    const tls = await createOrLoad(configured, names([]));
    const before = tls.fingerprint();
    await createRotatedPinned(configured, tls, names([]));
    expect(tls.fingerprint()).not.toBe(before);
  });

  test("pinned clients connect by an address the certificate does not name", async () => {
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([]));
    expect(CertInfo.covers(tls.resolver().ownInfo(), "203.0.113.50")).toBe(false);
    const server = tls.serverConfig();
    expect(await handshake(server, tls.fingerprint(), "203.0.113.50", [])).toBe(true);
  });

  test("configured paths win over the generated pair", async () => {
    const generated = tempdir();
    const own = await createOrLoad(config(generated), names([]));
    const elsewhere = tempdir();
    const configured = config(elsewhere);
    configured.tlsCert = path.join(generated, "tls/cert.pem");
    configured.tlsKey = path.join(generated, "tls/key.pem");
    const otherNames = names([ip("203.0.113.7")]);
    const loaded = await createOrLoad(configured, otherNames);
    expect(loaded.fingerprint()).toBe(own.fingerprint());
    expect(loaded.resolver().ownInfo().source).toBe("custom");
    expect(fs.existsSync(path.join(elsewhere, "tls"))).toBe(false);
  });

  test("unreadable, mismatched or empty files are errors", async () => {
    const dir = tempdir();
    const empty = path.join(dir, "empty.pem");
    fs.writeFileSync(empty, "");
    const missing = config(dir);
    missing.tlsCert = path.join(dir, "missing.pem");
    missing.tlsKey = empty;
    expect(await setupErrorKind(() => createOrLoad(missing, []))).toBe("Pem");
    const noCert = config(dir);
    noCert.tlsCert = empty;
    noCert.tlsKey = empty;
    expect(await setupErrorKind(() => createOrLoad(noCert, []))).toBe("NoCertificate");
    const one = tempdir();
    const two = tempdir();
    await createOrLoad(config(one), names([]));
    await createOrLoad(config(two), names([]));
    const mixed = config(dir);
    mixed.tlsCert = path.join(one, "tls/cert.pem");
    mixed.tlsKey = path.join(two, "tls/key.pem");
    expect(await setupErrorKind(() => createOrLoad(mixed, []))).toBe("Tls");
    const badRoot = config(one);
    badRoot.acme = new Acme();
    badRoot.acme.caRoot = path.join(dir, "no-root.pem");
    expect(await setupErrorKind(() => createOrLoad(badRoot, []))).toBe("Pem");
  });

  test("a test authority root is read from its file", async () => {
    const dir = tempdir();
    const [cert] = await pemPair(["ca.example.test"], 2090);
    const root = path.join(dir, "root.pem");
    expect(() => rootClient(root)).toThrow(SetupError);
    fs.writeFileSync(root, cert);
    expect(() => rootClient(root)).not.toThrow();
  });

  test("serves the own certificate until one is issued for the name", async () => {
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([]));
    const server = tls.serverConfig();
    // rustls advertises these protocols in `alpn_protocols`. Bun's TLS listener does not negotiate ALPN.
    // It sends acme-tls/1 hellos to `answerAcme` before TLS. The resolver's answer is asserted below.
    expect(server.alpnProtocols).toEqual(["h2", "http/1.1", "acme-tls/1"]);
    const fp = tls.fingerprint();
    expect(await handshake(server, fp, "work.example.com", ["h2"])).toBe(true);
    expect(await handshake(server, "0".repeat(64), "localhost", [])).toBe(false);
    expect(await handshake(server, fp, "work.example.com", ["acme-tls/1"])).toBe(false);
    // A normal hello stays with the listener. An unanswered validation hello gets rustls' fatal access_denied alert.
    const written: Uint8Array[] = [];
    let destroyed = false;
    const socket = {
      write: (data: Uint8Array, done?: () => void) => {
        written.push(data);
        done?.();
        return true;
      },
      destroy: () => {
        destroyed = true;
      },
    } as unknown as Socket;
    const first = Buffer.alloc(0);
    expect(tls.resolver().answerAcme(socket, first, { serverName: "work.example.com", alpn: ["h2"] })).toBe(false);
    expect(written).toEqual([]);
    expect(tls.resolver().answerAcme(socket, first, { serverName: "work.example.com", alpn: ["acme-tls/1"] })).toBe(
      true,
    );
    expect(written).toEqual([Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x31)]);
    expect(destroyed).toBe(true);

    const state = new AcmeConfig(["work.example.com"]).cache(new NoCache()).state();
    try {
      tls.resolver().setIssuer("work.example.com", state.resolver(), undefined);
      expect(await handshake(server, fp, "work.example.com", ["http/1.1"])).toBe(true);
      expect(await handshake(server, fp, "other.example.com", [])).toBe(true);
      expect(await handshake(server, fp, "work.example.com", ["acme-tls/1"])).toBe(false);
      const status: CertStatus = tls.resolver().nameCert("work.example.com").status;
      expect(status).toBe("issuing");
    } finally {
      state.stop();
    }
  });

  test("a refused validation hello closes the paused connection after the alert", async () => {
    const tls = await createOrLoad(config(tempdir()), names([]));
    const server = net.createServer({ pauseOnConnect: true }, (raw) => {
      tls.resolver().answerAcme(raw, Buffer.alloc(0), { serverName: "work.example.com", alpn: ["acme-tls/1"] });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const client = net.connect(port, "127.0.0.1");
      const received: Buffer[] = [];
      client.on("data", (chunk: Buffer) => received.push(chunk));
      const started = Date.now();
      // The client never ends its side: the server must close on its own, as rustls does.
      await new Promise<void>((resolve) => client.once("close", () => resolve()));
      expect(Date.now() - started).toBeLessThan(1000);
      expect(new Uint8Array(Buffer.concat(received))).toEqual(Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x31));
    } finally {
      server.close();
    }
  });

  test("the issued certificate answers for its name only", async () => {
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([]));
    const other = tempdir();
    const issuedTls = await createOrLoad(config(other), names([]));
    const fake = issued(issuedTls.resolver().ownKey());
    const info: CertInfo = { ...issuedTls.resolver().ownInfo(), source: "acme" };
    tls.resolver().setIssuer("work.example.com", fake, info);
    const server = tls.serverConfig();
    expect(await handshake(server, issuedTls.fingerprint(), "work.example.com", [])).toBe(true);
    expect(await handshake(server, tls.fingerprint(), "work.example.com", [])).toBe(false);
    expect(await handshake(server, tls.fingerprint(), "other.example.com", [])).toBe(true);
    expect(await handshake(server, issuedTls.fingerprint(), "other.example.com", [])).toBe(false);
    const state = tls.resolver().nameCert("WORK.example.com");
    expect(state.status).toBe("active");
    expect(state.certificate).toEqual(info);
    expect(tls.resolver().nameCert("other.example.com").status).toBe("error");
  });

  test("an uploaded certificate answers by name and the pin by address", async () => {
    const dir = tempdir();
    const tls = await createOrLoad(config(dir), names([ip("203.0.113.7")]));
    const [cert, key] = await pemPair(["work.example.com", "*.work.example.com"], 2090);
    const custom = parseCustom(cert, key);
    expect(custom.info.source).toBe("custom");
    expect(custom.info.names).toEqual(["work.example.com", "*.work.example.com"]);
    expect(toRfc3339(custom.info.not_after)).toBe("2090-01-01T00:00:00+00:00");
    let changes = 0;
    const stop = tls.resolver().onChange(() => {
      changes += 1;
    });
    tls.resolver().setCustom(custom);
    expect(changes).toBe(1);
    stop();
    const server = tls.serverConfig();
    const uploaded = sha(cert);
    for (const name of ["work.example.com", "chat.work.example.com"]) {
      expect([name, await handshake(server, uploaded, name, [])]).toEqual([name, true]);
    }
    for (const name of ["a.b.work.example.com", "other.example.com", "203.0.113.7"]) {
      expect([name, await handshake(server, tls.fingerprint(), name, [])]).toEqual([name, true]);
    }
    const state = tls.resolver().nameCert("chat.work.example.com");
    expect(state.status).toBe("active");
    expect(state.certificate).toEqual(custom.info);
    expect(tls.resolver().custom()?.source).toBe("custom");
    tls.resolver().setCustom(undefined);
    expect(await handshake(server, tls.fingerprint(), "work.example.com", [])).toBe(true);
    expect(tls.resolver().custom()).toBeUndefined();
  });

  test("uploads are checked", async () => {
    const [cert, key] = await pemPair(["work.example.com"], 2090);
    const [, otherKey] = await pemPair(["work.example.com"], 2090);
    const [oldCert, oldKey] = await pemPair(["work.example.com"], 2021);
    const [ipCert, ipKey] = await pemPair(["203.0.113.7"], 2090);
    expect(code("junk", key)).toEqual(["invalid_certificate", "cert_pem"]);
    expect(code(cert, "junk")).toEqual(["invalid_certificate", "key_pem"]);
    expect(code(cert, otherKey)).toEqual(["invalid_certificate", "key_pem"]);
    expect(code(oldCert, oldKey)).toEqual(["certificate_expired", "cert_pem"]);
    expect(code(ipCert, ipKey)).toEqual(["invalid_certificate", "cert_pem"]);
    expect(() => parseCustom(cert, key)).not.toThrow();
  });

  test("uploads are saved, loaded and removed", async () => {
    const dir = tempdir();
    expect(loadCustom(dir)).toBeUndefined();
    const [cert, key] = await pemPair(["work.example.com"], 2090);
    saveCustom(dir, cert, key);
    const mode = fs.statSync(path.join(dir, "tls/custom-key.pem")).mode;
    expect(mode & 0o777).toBe(0o600);
    let tls = await createOrLoad(config(dir), names([]));
    expect(tls.resolver().custom()?.names).toEqual(["work.example.com"]);
    const [oldCert, oldKey] = await pemPair(["old.example.com"], 2021);
    saveCustom(dir, oldCert, oldKey);
    const expired = loadCustom(dir);
    expect(expired).toBeDefined();
    tls = await createOrLoad(config(dir), names([]));
    tls.resolver().setCustom(expired);
    const state = tls.resolver().nameCert("old.example.com");
    expect(state.status).toBe("error");
    expect(state.error).toBeDefined();
    removeCustom(dir);
    removeCustom(dir);
    expect(loadCustom(dir)).toBeUndefined();
    fs.writeFileSync(path.join(dir, "tls/custom-cert.pem"), "junk");
    expect(() => loadCustom(dir)).toThrow(SetupError);
    expect((await createOrLoad(config(dir), names([]))).resolver().custom()).toBeUndefined();
  });

  test("wildcards cover one label", () => {
    const info: CertInfo = {
      source: "custom",
      names: ["*.example.com", "exact.test"],
      issuer: "x",
      not_after: nowTimestamp(),
    };
    expect(CertInfo.covers(info, "a.example.com")).toBe(true);
    expect(CertInfo.covers(info, "EXACT.test")).toBe(true);
    expect(CertInfo.covers(info, "example.com")).toBe(false);
    expect(CertInfo.covers(info, ".example.com")).toBe(false);
    expect(CertInfo.covers(info, "a.b.example.com")).toBe(false);
    expect(CertInfo.covers(info, "a.exact.test")).toBe(false);
  });

  test("a name is issuing until issued and failing after an error without one", () => {
    const day = 86_400_000_000n;
    const seen = new Seen();
    expect(seen.view().status).toBe("issuing");
    seen.error = "refused";
    expect(seen.view().status).toBe("error");
    const info: CertInfo = {
      source: "acme",
      names: ["work.example.com"],
      issuer: "x",
      not_after: timestampFromMicros(timestampMicros(nowTimestamp()) + 30n * day),
    };
    seen.issued = { ...info };
    expect(seen.view().status).toBe("active");
    expect(seen.view().error).toBe("refused");
    info.not_after = timestampFromMicros(timestampMicros(nowTimestamp()) - day);
    seen.issued = info;
    expect(seen.view().status).toBe("error");
  });

  test("the domain and prefixes get one task per name not covered by the upload", async () => {
    const dir = tempdir();
    const configured = config(dir);
    configured.acme = new Acme();
    configured.acme.directory = "https://127.0.0.1:1/directory";
    const tls = await createOrLoad(configured, names([]));
    const resolver = tls.resolver();
    try {
      resolver.setPrefixes(["chat", "erp", "chat"]);
      expect(resolver.acmeNames()).toEqual([]);
      resolver.setDomain("work.example.com");
      expect(resolver.domain()).toBe("work.example.com");
      expect(resolver.acmeNames()).toEqual(["chat.work.example.com", "erp.work.example.com", "work.example.com"]);
      const [cert, key] = await pemPair(["*.work.example.com"], 2090);
      resolver.setCustom(parseCustom(cert, key));
      expect(resolver.acmeNames()).toEqual(["work.example.com"]);
      let status = resolver.nameCert("work.example.com").status;
      for (let i = 0; i < 100; i += 1) {
        if (status === "error") break;
        await Bun.sleep(50);
        status = resolver.nameCert("work.example.com").status;
      }
      expect(status).toBe("error");
    } finally {
      resolver.setDomain(undefined);
    }
    expect(resolver.acmeNames()).toEqual([]);
  });
});

// Data v0.2.5 wrote, and rustls' refusals

/// A fixed P-384 key derived from `seed`, so no key material sits in the source.
function seedKey(seed: string): string {
  const d = createHash("sha384").update(seed).digest();
  const ecdh = createECDH("secp384r1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const jwk = {
    kty: "EC",
    crv: "P-384",
    d: d.toString("base64url"),
    x: point.subarray(1, 49).toString("base64url"),
    y: point.subarray(49).toString("base64url"),
  };
  return String(createPrivateKey({ key: jwk, format: "jwk" }).export({ format: "pem", type: "pkcs8" }));
}

/// The pinned pair from v0.2.5.
/// Its certificate matches rcgen 0.14's `CertificateParams::new(names).self_signed(key)`, including the signature.
/// The key is `seedKey("rcgen 0.14 vector")`. Runtime PKCS#8 output matches ring's byte for byte.
const V025_PINNED_CERT = [
  "308201c43082014ba0030201020214711e68a64fd54c09ee991a4c96938b7916728960300a06082a8648ce3d04030330",
  "21311f301d06035504030c16726367656e2073656c66207369676e656420636572743020170d37353031303130303030",
  "30305a180f34303936303130313030303030305a3021311f301d06035504030c16726367656e2073656c66207369676e",
  "656420636572743076301006072a8648ce3d020106052b81040022036200042dd2bb1885bfe8c5bf05fd788ac035ab94",
  "3ee3c2de2bd9b869b4b0d27b52e76bf9875809a20c1181fa1dc959353c0283b16684a8134129e80fc8915f5ea9a189de",
  "4a1396f5f127f7889ceb5970d31c42195105df65fc69c2e0d33ecf3dde0836a3423040303e0603551d11043730358210",
  "776f726b2e6578616d706c652e636f6d8704cb00710782096c6f63616c686f7374871000000000000000000000000000",
  "000001300a06082a8648ce3d040303036700306402302ff5e6dd79372e3846cc4b087979504b2c69dc288e9d658db508",
  "35e9375c86272f6eaf409460388c30ba53b4001e346b02301dbdda262d9bc2f7759984595bd4903b276119a5c17a2892",
  "52dec6185754e1b3d3c094d346196961d3d0abad558a4858",
].join("");

/// Runs openssl in `dir`, bounded, failing the test when it fails.
async function openssl(dir: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["timeout", "60", "openssl", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(`openssl ${args.join(" ")}: ${err}`);
}

/// A key made by `openssl genpkey <genpkey>` and a certificate for work.example.com valid for 30 days: X.509 v3
/// with `extensions` (`-addext` values) besides its name, or v1 without extensions.
async function opensslPair(genpkey: string[], options: { v1?: boolean; extensions?: string[] } = {}): Promise<[string, string]> {
  const dir = tempdir();
  await openssl(dir, ["genpkey", ...genpkey, "-out", "key.pem"]);
  const subject = ["-subj", "/CN=work.example.com", "-days", "30"];
  if (options.v1 === true) {
    await openssl(dir, ["req", "-new", "-key", "key.pem", "-subj", "/CN=work.example.com", "-out", "req.pem"]);
    await openssl(dir, ["x509", "-req", "-in", "req.pem", "-signkey", "key.pem", "-days", "30", "-out", "cert.pem"]);
  } else {
    const extensions = ["subjectAltName=DNS:work.example.com", ...(options.extensions ?? [])].flatMap((e) => ["-addext", e]);
    await openssl(dir, ["req", "-x509", "-key", "key.pem", ...subject, ...extensions, "-out", "cert.pem"]);
  }
  return [fs.readFileSync(path.join(dir, "cert.pem"), "utf8"), fs.readFileSync(path.join(dir, "key.pem"), "utf8")];
}

/// The upload's refusal as [code, field], or "accepted".
function verdict(certPem: string, keyPem: string): [string, string] | "accepted" {
  try {
    parseCustom(certPem, keyPem);
    return "accepted";
  } catch (error) {
    if (error instanceof SetupError && error.variant.kind === "Field") return [error.variant.code, error.variant.field];
    throw error;
  }
}

/// The base64 lines of a PEM block.
function pemBody(pem: string): string[] {
  return pem.split("\n").filter((line) => line !== "" && !line.startsWith("-----"));
}

/// `lines` as a PEM block labelled `label`, with `eol` line ends.
function pemWrap(label: string, lines: string[], eol = "\n"): string {
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`, ""].join(eol);
}

describe("v0.2.5 data", () => {
  const pinnedNames = ["work.example.com", "203.0.113.7", "localhost", "::1"];
  const der = new Uint8Array(Buffer.from(V025_PINNED_CERT, "hex"));
  const cert = certificatePem(der);
  const key = seedKey("rcgen 0.14 vector");

  test("the rcgen pinned pair loads with the same pin and names", () => {
    expect(new X509Certificate(cert).verify(createPublicKey(key))).toBe(true);
    const dir = tempdir();
    fs.mkdirSync(path.join(dir, "tls"));
    fs.writeFileSync(path.join(dir, "tls/cert.pem"), cert);
    fs.writeFileSync(path.join(dir, "tls/key.pem"), key);
    const tls = load(config(dir));
    expect(tls.fingerprint()).toBe(sha256Hex(der));
    expect(fingerprint(config(dir))).toBe(sha256Hex(der));
    expect(tls.resolver().ownInfo()).toEqual({
      source: "self_signed",
      names: pinnedNames,
      issuer: "rcgen self signed cert",
      not_after: "4096-01-01T00:00:00Z",
    });
    // The same files as tls_cert/tls_key, and as an upload.
    const configured = config(tempdir());
    configured.tlsCert = path.join(dir, "tls/cert.pem");
    configured.tlsKey = path.join(dir, "tls/key.pem");
    expect(load(configured).resolver().ownInfo().source).toBe("custom");
    expect(parseCustom(cert, key).info.names).toEqual(pinnedNames);
  });

  test("an issued certificate in the ACME cache layout is read", async () => {
    // rustls-acme's cached_cert file: the key PEM, an empty line, then the chain as the authority sent it.
    const [leafCert, leafKey] = await pemPair(["work.example.com"], 2090);
    const [root] = await pemPair(["ca.example.test"], 2091);
    const seen = new Seen();
    new Watched(new NoCache(), seen).note(bytes(`${leafKey}\n${leafCert}${root}`));
    expect(seen.issued?.names).toEqual(["work.example.com"]);
    expect(seen.issued?.source).toBe("acme");
    expect(seen.issued?.not_after).toBe(timestampFromMicros(BigInt(Date.UTC(2090, 0, 1)) * 1000n));
  });

  test("uploads in the white space forms rustls took still load", async () => {
    const [uploadCert, uploadKey] = await pemPair(["work.example.com"], 2090);
    const certLines = pemBody(uploadCert);
    const unpadded = [...certLines.slice(0, -1), (certLines.at(-1) ?? "").replace(/=+$/, "")];
    const forms: [string, string][] = [
      ["crlf", uploadCert.replaceAll("\n", "\r\n")],
      ["cr", uploadCert.replaceAll("\n", "\r")],
      ["spaces and tabs around lines", pemWrap("CERTIFICATE", certLines.map((line) => ` \t${line}  `))],
      ["blank lines", pemWrap("CERTIFICATE", certLines.flatMap((line) => [line, ""]))],
      ["unpadded", pemWrap("CERTIFICATE", unpadded)],
      ["one line", pemWrap("CERTIFICATE", [certLines.join("")])],
      ["text around", `subject=CN=work.example.com\n${uploadCert}trailing words\n`],
      ["trailing spaces after the markers", uploadCert.replace("CERTIFICATE-----\n", "CERTIFICATE-----   \n")],
    ];
    const expected = parseCustom(uploadCert, uploadKey).info;
    for (const [form, text] of forms) expect([form, parseCustom(text, uploadKey).info]).toEqual([form, expected]);
    // A P-384 PKCS#8 key is 185 bytes, so its base64 always ends in "=".
    const keyLines = pemBody(uploadKey);
    expect(keyLines.at(-1)).toMatch(/[^=]=$/);
    const keyForms: [string, string][] = [
      ["crlf", uploadKey.replaceAll("\n", "\r\n")],
      ["cr", uploadKey.replaceAll("\n", "\r")],
      ["spaces and tabs around lines", pemWrap("PRIVATE KEY", keyLines.map((line) => `\t ${line} `))],
      ["unpadded", pemWrap("PRIVATE KEY", [...keyLines.slice(0, -1), (keyLines.at(-1) ?? "").replace(/=+$/, "")])],
    ];
    for (const [form, text] of keyForms) expect([form, parseCustom(uploadCert, text).info]).toEqual([form, expected]);
    // The forms load from the saved files at start too.
    const dir = tempdir();
    saveCustom(dir, forms[1]?.[1] ?? "", uploadKey.replaceAll("\n", "\r\n"));
    expect(loadCustom(dir)?.info).toEqual(expected);
  });
});

describe("rustls' refusals of a pair", () => {
  test("keys rustls cannot sign with are refused on key_pem", async () => {
    const refused: [string, string[]][] = [
      ["RSA 1024", ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:1024"]],
      ["RSA 2048 e=3", ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-pkeyopt", "rsa_keygen_pubexp:3"]],
      ["P-521", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-521"]],
      ["secp256k1", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:secp256k1"]],
      ["Ed448", ["-algorithm", "ED448"]],
    ];
    for (const [kind, genpkey] of refused) {
      const [cert, key] = await opensslPair(genpkey);
      expect([kind, verdict(cert, key)]).toEqual([kind, ["invalid_certificate", "key_pem"]]);
    }
    const accepted: [string, string[]][] = [
      ["RSA 2048", ["-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"]],
      ["P-256", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"]],
      ["P-384", ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-384"]],
      ["Ed25519", ["-algorithm", "ED25519"]],
    ];
    for (const [kind, genpkey] of accepted) {
      const [cert, key] = await opensslPair(genpkey);
      expect([kind, verdict(cert, key)]).toEqual([kind, "accepted"]);
    }
  }, 60_000);

  test("an encrypted key, a public key or another certificate's key is refused on key_pem", async () => {
    const p256 = ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"];
    const [cert, key] = await opensslPair(p256);
    const [, other] = await opensslPair(p256);
    const encrypted = String(
      createPrivateKey(key).export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase: "secret" }),
    );
    const publicOnly = String(createPublicKey(key).export({ format: "pem", type: "spki" }));
    for (const wrong of [encrypted, publicOnly, other, cert]) {
      expect(verdict(cert, wrong)).toEqual(["invalid_certificate", "key_pem"]);
    }
  });

  test("a v1 certificate or an unknown critical extension is refused; known critical ones are not", async () => {
    const p256 = ["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"];
    const [v1, v1Key] = await opensslPair(p256, { v1: true });
    expect(verdict(v1, v1Key)).toEqual(["invalid_certificate", "key_pem"]);
    const [critical, criticalKey] = await opensslPair(p256, { extensions: ["1.2.3.4.5=critical,DER:0500"] });
    expect(verdict(critical, criticalKey)).toEqual(["invalid_certificate", "key_pem"]);
    const [plain, plainKey] = await opensslPair(p256, { extensions: ["1.2.3.4.5=DER:0500"] });
    expect(verdict(plain, plainKey)).toBe("accepted");
    const known = ["keyUsage=critical,digitalSignature", "extendedKeyUsage=critical,serverAuth", "basicConstraints=critical,CA:FALSE"];
    const [usage, usageKey] = await opensslPair(p256, { extensions: known });
    expect(verdict(usage, usageKey)).toBe("accepted");
  });

  test("a certificate that does not parse is refused on cert_pem; bytes after it on key_pem", async () => {
    const [cert, key] = await pemPair(["work.example.com"], 2090);
    const der = new Uint8Array(new X509Certificate(cert).raw);
    const truncated = certificatePem(der.subarray(0, 100));
    const garbage = certificatePem(new TextEncoder().encode("not a certificate"));
    for (const bad of [truncated, garbage]) expect(verdict(bad, key)).toEqual(["invalid_certificate", "cert_pem"]);
    // x509-parser read the names and ignored the bytes; webpki refused them when rustls checked the pair.
    const trailing = certificatePem(Uint8Array.from([...der, 0, 0]));
    expect(verdict(trailing, key)).toEqual(["invalid_certificate", "key_pem"]);
    expect(CertInfo.parse("custom", Uint8Array.from([...der, 0, 0])).names).toEqual(["work.example.com"]);
  });

  test("tls_cert/tls_key rustls refuses do not load", async () => {
    for (const options of [{ v1: true }, { extensions: ["1.2.3.4.5=critical,DER:0500"] }]) {
      const [cert, key] = await opensslPair(["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"], options);
      const dir = tempdir();
      const configured = config(dir);
      configured.tlsCert = path.join(dir, "cert.pem");
      configured.tlsKey = path.join(dir, "key.pem");
      fs.writeFileSync(configured.tlsCert, cert);
      fs.writeFileSync(configured.tlsKey, key);
      expect(await setupErrorKind(() => load(configured))).toBe("Tls");
    }
    const [cert, key] = await opensslPair(["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-521"]);
    const dir = tempdir();
    const configured = config(dir);
    configured.tlsCert = path.join(dir, "cert.pem");
    configured.tlsKey = path.join(dir, "key.pem");
    fs.writeFileSync(configured.tlsCert, cert);
    fs.writeFileSync(configured.tlsKey, key);
    expect(await setupErrorKind(() => createOrLoad(configured, []))).toBe("Tls");
  }, 30_000);

  test("authority roots must parse; v1 roots are fine", async () => {
    const dir = tempdir();
    const [v1] = await opensslPair(["-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"], { v1: true });
    const good = path.join(dir, "v1.pem");
    fs.writeFileSync(good, v1);
    expect(rootClient(good)).toBe(certificatePem(new Uint8Array(new X509Certificate(v1).raw)));
    const bad = path.join(dir, "bad.pem");
    fs.writeFileSync(bad, `${v1}${certificatePem(Uint8Array.of(0x30, 0x03, 0x02, 0x01, 0x01))}`);
    expect(await setupErrorKind(() => rootClient(bad))).toBe("Tls");
  });
});
