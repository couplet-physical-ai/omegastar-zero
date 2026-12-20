import { afterAll, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

import { isConnectOrTimeout } from "./error.ts";
import { captureLeafCertificate, CertificateRefused, HttpClient } from "./http.ts";
import { ANY_SIGALGS, peerChain, WEBPKI_SIGALGS, webpkiChainRefusal, webpkiLeafKeyRefusal } from "./webpki.ts";

// Version 0.2.5 used rustls-webpki with ring to check server chains.
// It rejected SHA-1 and other unsupported certificate signatures, unsupported issuer keys, and distrusted keys.
// It also rejected server keys unsupported by the handshake signature schemes.
// BoringSSL accepts SHA-1, weak RSA keys, unsupported curves, and distrusted keys.
// Fixtures come from testdata/webpki/mk.sh.

const dir = join(import.meta.dir, "testdata", "webpki");
const text = (name: string): string => readFileSync(join(dir, `${name}.pem`), "utf8");
/// The certificates of a fixture file, DER, in file order (server certificate first).
const ders = (name: string): Uint8Array[] =>
  (text(name).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((pem) => new X509Certificate(pem).raw);
/// A chain as a server sends it, then its root.
const chain = (name: string, root: string): Uint8Array[] => [...ders(name), ...ders(root)];
const fingerprint = (der: Uint8Array): string => createHash("sha256").update(der).digest("hex");

type Code = CertificateRefused["code"];
const ALGORITHM: Code = "ERR_TLS_CERT_UNSUPPORTED_SIGNATURE_ALGORITHM";
const KEY: Code = "ERR_TLS_CERT_UNSUPPORTED_KEY";

describe("webpkiChainRefusal on DER chains", () => {
  test.each([
    ["RSA-2048 with SHA-256", "rsa", "rsa-root"],
    ["P-256 with ECDSA SHA-256", "ec", "ec-root"],
    ["P-384 with ECDSA SHA-384", "p384", "p384-root"],
    ["an Ed25519 server key under an Ed25519 intermediate", "ed25519", "ec-root"],
    ["RSA-PSS with SHA-256 and a 32-byte salt", "pss", "rsa-root"],
    ["a root (the anchor) signed with SHA-1", "under-sha1-root", "sha1-root"],
  ])("accepts %s", (_, name, root) => {
    expect(webpkiChainRefusal(chain(name, root))).toBeUndefined();
  });

  test("accepts a self-signed server certificate trusted as its own root", () => {
    expect(webpkiChainRefusal(ders("self-ec"))).toBeUndefined();
  });

  test("checks a chain that stops below the anchor by algorithm alone at its top", () => {
    expect(webpkiChainRefusal(ders("rsa"))).toBeUndefined();
    expect(webpkiChainRefusal(ders("sha1-inter"))?.code).toBe(ALGORITHM);
  });

  test("accepts an empty chain (nothing to check)", () => {
    expect(webpkiChainRefusal([])).toBeUndefined();
  });

  test.each([
    ["an intermediate signed with sha1WithRSAEncryption", "sha1-inter", "rsa-root", "certificate 2 of the chain is signed with an unsupported algorithm (sha1WithRSAEncryption)"],
    ["a server certificate signed with ecdsa-with-SHA512", "ecdsa-sha512", "ec-root", "the server certificate is signed with an unsupported algorithm (ecdsa-with-SHA512)"],
    ["RSA-PSS with a 20-byte salt", "pss-salt20", "rsa-root", "the server certificate is signed with an unsupported algorithm"],
  ])("refuses %s", (_, name, root, message) => {
    const refusal = webpkiChainRefusal(chain(name, root));
    expect(refusal).toBeInstanceOf(CertificateRefused);
    expect(refusal?.code).toBe(ALGORITHM);
    expect(refusal?.message).toStartWith(`invalid peer certificate: ${message}`);
  });

  test("refuses a self-signed server certificate signed with SHA-1, checked against itself as webpki does", () => {
    expect(webpkiChainRefusal(ders("self-sha1"))?.code).toBe(ALGORITHM);
  });

  test.each([
    ["an RSA-1024 server key under a good chain", "rsa1024", "rsa-root", "the server certificate has an unsupported public key (an RSA key of 1024 bits)"],
    ["a P-521 server key", "p521", "ec-root", "the server certificate has an unsupported public key (an EC key on secp521r1)"],
    ["an RSA-1024 intermediate signing the server certificate", "rsa1024-inter", "rsa-root", "the server certificate is signed by an unsupported key (an RSA key of 1024 bits, sha256WithRSAEncryption)"],
    ["an RSA-1024 root signing the intermediate", "under-rsa1024-root", "rsa1024-root", "certificate 2 of the chain is signed by an unsupported key (an RSA key of 1024 bits"],
  ])("refuses %s", (_, name, root, message) => {
    const refusal = webpkiChainRefusal(chain(name, root));
    expect(refusal).toBeInstanceOf(CertificateRefused);
    expect(refusal?.code).toBe(KEY);
    expect(refusal?.message).toStartWith(`invalid peer certificate: ${message}`);
  });

  test("refuses a chain carrying a key webpki distrusts, wherever it sits", () => {
    const [leaf] = ders("ec");
    const [distrusted] = ders("distrusted-inter");
    const [root] = ders("ec-root");
    if (leaf === undefined || distrusted === undefined || root === undefined) throw new Error("fixtures");
    const refusal = webpkiChainRefusal([leaf, distrusted, root]);
    expect(refusal?.code).toBe("ERR_TLS_CERT_DISTRUSTED");
    expect(refusal?.message).toBe("invalid peer certificate: certificate 2 of the chain has a distrusted public key");
    expect(webpkiChainRefusal([distrusted, root])?.code).toBe("ERR_TLS_CERT_DISTRUSTED");
  });
});

describe("webpkiLeafKeyRefusal (the handshake signature, as v0.2.5's pinned verifiers)", () => {
  test("accepts RSA 2048-8192, P-256, P-384 and Ed25519 server keys", () => {
    for (const name of ["rsa", "ec", "p384", "ed25519", "pss", "self-sha1"]) expect(webpkiLeafKeyRefusal(ders(name)[0] ?? new Uint8Array())).toBeUndefined();
  });

  test("refuses RSA-1024 and P-521 server keys", () => {
    expect(webpkiLeafKeyRefusal(ders("rsa1024")[0] ?? new Uint8Array())?.code).toBe(KEY);
    expect(webpkiLeafKeyRefusal(ders("p521")[0] ?? new Uint8Array())?.code).toBe(KEY);
  });
});

test("WEBPKI_SIGALGS lists rustls' ring schemes in its order; ANY_SIGALGS reqwest's NoVerifier list less ed448", () => {
  expect(WEBPKI_SIGALGS).toBe(
    "ecdsa_secp384r1_sha384:ecdsa_secp256r1_sha256:ed25519:rsa_pss_rsae_sha512:rsa_pss_rsae_sha384:rsa_pss_rsae_sha256:rsa_pkcs1_sha512:rsa_pkcs1_sha384:rsa_pkcs1_sha256",
  );
  expect(ANY_SIGALGS).toBe(
    "rsa_pkcs1_sha1:ecdsa_sha1:rsa_pkcs1_sha256:ecdsa_secp256r1_sha256:rsa_pkcs1_sha384:ecdsa_secp384r1_sha384:rsa_pkcs1_sha512:ecdsa_secp521r1_sha512:rsa_pss_rsae_sha256:rsa_pss_rsae_sha384:rsa_pss_rsae_sha512:ed25519",
  );
  // The TLS library takes both lists.
  expect(() => tls.createSecureContext({ sigalgs: WEBPKI_SIGALGS })).not.toThrow();
  expect(() => tls.createSecureContext({ sigalgs: ANY_SIGALGS })).not.toThrow();
});

test("importing core/http.ts does not load @peculiar/x509 (the CLI does not pay for it)", () => {
  const loaded = 'Object.keys(require.cache).filter((k) => k.includes("@peculiar") || k.includes("reflect-metadata")).length';
  const probe = [
    `const http = await import(${JSON.stringify(join(import.meta.dir, "http.ts"))});`,
    `const webpki = await import(${JSON.stringify(join(import.meta.dir, "webpki.ts"))});`,
    `const before = ${loaded};`,
    `webpki.webpkiChainRefusal([new (require("node:crypto").X509Certificate)(${JSON.stringify(text("ec-root"))}).raw]);`,
    `console.log(typeof http.HttpClient, before, ${loaded} > 0);`,
  ].join("\n");
  const run = Bun.spawnSync([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString().trim()).toBe("function 0 true");
});

const servers: tls.Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
});

interface Served {
  port: number;
  bytes: () => number;
}

/// Starts a TLS server with fixture `name` as its certificate and key.
/// The server answers received bytes with status 200 and counts the bytes.
async function serve(name: string): Promise<Served> {
  const pem = text(name);
  let bytes = 0;
  const server = tls.createServer({ cert: pem, key: pem }, (socket) => {
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { port: typeof address === "object" && address !== null ? address.port : 0, bytes: () => bytes };
}

/// The verified chain of a TLS connection to `port` trusting `root`, as peerChain reads it.
async function verifiedChain(port: number, root: string): Promise<Uint8Array[]> {
  const socket = tls.connect({ host: "127.0.0.1", port, servername: "localhost", ca: text(root), sigalgs: WEBPKI_SIGALGS });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });
    expect(socket.authorized).toBe(true);
    return peerChain(socket);
  } finally {
    socket.destroy();
  }
}

describe("peerChain on a live connection", () => {
  test("reads the server certificate, the intermediate it sent and the trusted root, once each", async () => {
    const server = await serve("rsa");
    const read = await verifiedChain(server.port, "rsa-root");
    expect(read.map(fingerprint)).toEqual(chain("rsa", "rsa-root").map(fingerprint));
    expect(webpkiChainRefusal(read)).toBeUndefined();
  });

  test("reads a self-signed server certificate once", async () => {
    const server = await serve("self-ec");
    const read = await verifiedChain(server.port, "self-ec");
    expect(read.map(fingerprint)).toEqual(ders("self-ec").map(fingerprint));
    expect(webpkiChainRefusal(read)).toBeUndefined();
  });

  test.each<[string, string, string, Code | undefined]>([
    ["P-256", "ec", "ec-root", undefined],
    ["P-384", "p384", "p384-root", undefined],
    ["Ed25519", "ed25519", "ec-root", undefined],
    ["an anchor signed with SHA-1", "under-sha1-root", "sha1-root", undefined],
    ["a SHA-1 intermediate", "sha1-inter", "rsa-root", ALGORITHM],
    ["an RSA-1024 server key", "rsa1024", "rsa-root", KEY],
  ])("the TLS library accepts %s; webpkiChainRefusal decides", async (_, name, root, code) => {
    const server = await serve(name);
    const read = await verifiedChain(server.port, root);
    expect(read).toHaveLength(3);
    expect(webpkiChainRefusal(read)?.code).toBe(code);
  });

  test("an unverified connection's chain ends at the last certificate the server sent", async () => {
    const server = await serve("rsa");
    const socket = tls.connect({ host: "127.0.0.1", port: server.port, servername: "localhost", rejectUnauthorized: false });
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });
    const read = peerChain(socket);
    socket.destroy();
    expect(read.map(fingerprint)).toEqual(ders("rsa").map(fingerprint));
  });
});

async function outcome(client: HttpClient, port: number): Promise<{ status?: number; error?: Error }> {
  try {
    const response = await client.fetch(`https://localhost:${port}/`);
    await response.text();
    return { status: response.status };
  } catch (error) {
    return { error: error as Error };
  }
}

/// The CertificateRefused behind a client error, if any.
function refusalOf(error: Error | undefined): CertificateRefused | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    if (current instanceof CertificateRefused) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("HttpClient refuses what webpki refused, before any request byte (platform mode)", () => {
  test.each<[string, string, string, Code]>([
    ["a SHA-1 intermediate", "sha1-inter", "rsa-root", ALGORITHM],
    ["an RSA-1024 server key", "rsa1024", "rsa-root", KEY],
  ])("%s under a trusted root", async (_, name, root, code) => {
    const server = await serve(name);
    const result = await outcome(new HttpClient({ ca: text(root) }), server.port);
    expect(result.status).toBeUndefined();
    expect(refusalOf(result.error)?.code).toBe(code);
    expect(isConnectOrTimeout(result.error)).toBe(true);
    expect(server.bytes()).toBe(0);
  });

  test.each([
    ["RSA-2048 with SHA-256", "rsa", "rsa-root"],
    ["P-256", "ec", "ec-root"],
    ["P-384", "p384", "p384-root"],
    ["an Ed25519 server key (ring's schemes offer ed25519)", "ed25519", "ec-root"],
    ["an anchor signed with SHA-1", "under-sha1-root", "sha1-root"],
  ])("answers 200 for %s", async (_, name, root) => {
    const server = await serve(name);
    const result = await outcome(new HttpClient({ ca: text(root) }), server.port);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
    expect(server.bytes()).toBeGreaterThan(0);
  });

  test("a TLS 1.2 server that signs the handshake only with rsa_pkcs1_sha1 is refused; BoringSSL alone accepts it", async () => {
    if (Bun.which("openssl") === null) return;
    const work = mkdtempSync(join(tmpdir(), "webpki-"));
    const [leaf, inter] = text("rsa").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/g) ?? [];
    writeFileSync(join(work, "leaf.pem"), leaf ?? "");
    writeFileSync(join(work, "inter.pem"), inter ?? "");
    const server = Bun.spawn(
      [
        "openssl", "s_server", "-accept", "127.0.0.1:0", "-tls1_2", "-sigalgs", "rsa_pkcs1_sha1", "-cipher", "DEFAULT@SECLEVEL=0",
        "-cert", join(work, "leaf.pem"), "-cert_chain", join(work, "inter.pem"), "-key", join(dir, "rsa.pem"), "-www",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 30_000 },
    );
    try {
      let seen = "";
      const reader = server.stdout.getReader();
      let port = 0;
      while (port === 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`openssl s_server: ${seen}`);
        seen += new TextDecoder().decode(value);
        port = Number(/ACCEPT 127\.0\.0\.1:(\d+)/.exec(seen)?.[1] ?? 0);
      }
      reader.releaseLock();
      const plain = tls.connect({ host: "127.0.0.1", port, servername: "localhost", ca: text("rsa-root") });
      await new Promise<void>((resolve, reject) => {
        plain.once("secureConnect", resolve);
        plain.once("error", reject);
      });
      expect(plain.authorized).toBe(true);
      plain.destroy();
      const result = await outcome(new HttpClient({ ca: text("rsa-root") }), port);
      expect(result.status).toBeUndefined();
      expect(result.error?.message).toContain("HANDSHAKE_FAILURE");
      expect(isConnectOrTimeout(result.error)).toBe(true);
    } finally {
      server.kill();
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("pinned clients: the pin for the certificate, ring's algorithms for the handshake signature", () => {
  test("a pinned RSA-1024 server key is refused before any request byte", async () => {
    const server = await serve("rsa1024");
    const pin = fingerprint(ders("rsa1024")[0] ?? new Uint8Array());
    const result = await outcome(new HttpClient({ pinned: pin }), server.port);
    expect(result.status).toBeUndefined();
    expect(refusalOf(result.error)?.code).toBe(KEY);
    expect(isConnectOrTimeout(result.error)).toBe(true);
    expect(server.bytes()).toBe(0);
  });

  test.each(["ec", "ed25519", "sha1-inter"])("a pinned %s server answers (its chain is not checked)", async (name) => {
    const server = await serve(name);
    const pin = fingerprint(ders(name)[0] ?? new Uint8Array());
    const result = await outcome(new HttpClient({ pinned: pin }), server.port);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(200);
  });
});

test("acceptInvalidCerts accepts them all and offers NoVerifier's schemes (P-521, Ed25519), as danger_accept_invalid_certs did", async () => {
  for (const name of ["sha1-inter", "rsa1024", "p521", "ed25519", "self-sha1"]) {
    const server = await serve(name);
    const result = await outcome(new HttpClient({ acceptInvalidCerts: true }), server.port);
    expect(result.status).toBe(200);
  }
});

test("captureLeafCertificate offers ring's schemes, so it reads an Ed25519 server's certificate", async () => {
  const server = await serve("ed25519");
  const leaf = await captureLeafCertificate(`https://127.0.0.1:${server.port}/`, { timeoutMs: 10_000 });
  expect(leaf === undefined ? undefined : fingerprint(leaf)).toBe(fingerprint(ders("ed25519")[0] ?? new Uint8Array()));
});
