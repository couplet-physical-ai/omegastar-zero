// Tests of x509.ts. These byte vectors were produced by rcgen 0.14.12 and 0.13.2 with the same keys.
// The certificate bodies must match except for the random ECDSA signatures.

import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import * as asn1js from "asn1js";

import {
  acmeIdentifier,
  Certificate,
  certificateParams,
  certificatePem,
  createSelfSigned,
  createSimpleSelfSigned,
  createTlsAlpn01Certificate,
  EcKey,
  PemError,
  pemBlocks,
  RcgenError,
} from "./x509.ts";

/// A fixed key derived from `seed`, so the vectors below need no key material in the source.
function keyFromSeed(curve: "P-256" | "P-384", seed: string): EcKey {
  const d = crypto.createHash(curve === "P-256" ? "sha256" : "sha384").update(seed).digest();
  const ecdh = crypto.createECDH(curve === "P-256" ? "prime256v1" : "secp384r1");
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const n = (pub.length - 1) / 2;
  const jwk = {
    kty: "EC",
    crv: curve,
    d: d.toString("base64url"),
    x: pub.subarray(1, 1 + n).toString("base64url"),
    y: pub.subarray(1 + n).toString("base64url"),
  };
  return EcKey.from(crypto.createPrivateKey({ key: jwk, format: "jwk" }));
}

/// The elements of the DER SEQUENCE `der`, read by asn1js.
function elements(der: Uint8Array): asn1js.AsnType[] {
  const parsed = asn1js.fromBER(der);
  expect(parsed.offset).toBe(der.length);
  return (parsed.result as asn1js.Sequence).valueBlock.value;
}

/// The first element of a certificate (its TBS), as hex.
function body(der: Uint8Array): string {
  return Buffer.from(elements(der)[0]?.valueBeforeDecodeView ?? new Uint8Array()).toString("hex");
}

/// The identifier octet of each element of the certificate's TBS.
function tbsTags(der: Uint8Array): number[] {
  const tbs = elements(der)[0]?.valueBeforeDecodeView ?? new Uint8Array();
  return elements(tbs).map((element) => element.valueBeforeDecodeView[0] ?? 0);
}

async function openssl(args: string[], input?: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["timeout", "20", "openssl", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: out + err };
}

function pemDer(pem: string): Uint8Array {
  return pemBlocks(pem)[0]?.contents ?? new Uint8Array();
}

/// A P-521 private key as JWK coordinates (the runtime cannot generate P-521 keys, but it reads them).
function p521Jwk(): { d: string; x: string; y: string } {
  const ecdh = crypto.createECDH("secp521r1");
  ecdh.generateKeys();
  const point = ecdh.getPublicKey();
  return {
    d: ecdh.getPrivateKey().toString("base64url"),
    x: point.subarray(1, 67).toString("base64url"),
    y: point.subarray(67).toString("base64url"),
  };
}

const NAMES = ["work.example.com", "203.0.113.7", "localhost", "::1"];

/// Whether the certificate's SAN extension is marked critical.
function critical(der: Uint8Array): boolean {
  return body(der).includes("0603551d110101ff");
}

/// A `GeneralNames` value of dNSName entries with these raw bytes (asn1js), for custom SAN extensions.
function dnsNames(...names: Uint8Array[]): Uint8Array {
  const entries = names.map((name) => new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 2 }, valueHex: name }));
  return new Uint8Array(new asn1js.Sequence({ value: entries }).toBER());
}

// rcgen 0.14.12: CertificateParams::new(NAMES).self_signed(&keyFromSeed("P-384", "rcgen 0.14 vector")).
const SELF_TBS = [
  "3082014ba0030201020214711e68a64fd54c09ee991a4c96938b7916728960300a06082a8648ce3d0403033021311f30",
  "1d06035504030c16726367656e2073656c66207369676e656420636572743020170d3735303130313030303030305a18",
  "0f34303936303130313030303030305a3021311f301d06035504030c16726367656e2073656c66207369676e65642063",
  "6572743076301006072a8648ce3d020106052b81040022036200042dd2bb1885bfe8c5bf05fd788ac035ab943ee3c2de",
  "2bd9b869b4b0d27b52e76bf9875809a20c1181fa1dc959353c0283b16684a8134129e80fc8915f5ea9a189de4a1396f5",
  "f127f7889ceb5970d31c42195105df65fc69c2e0d33ecf3dde0836a3423040303e0603551d11043730358210776f726b",
  "2e6578616d706c652e636f6d8704cb00710782096c6f63616c686f7374871000000000000000000000000000000001",
].join("");

// rcgen 0.13.2, as rustls-acme's tls_alpn_01: CertificateParams::new([NAMES[0]]) with
// CustomExtension::new_acme_identifier(&[7; 32]), self-signed with keyFromSeed("P-256", "rcgen 0.13 vector").
const CHALLENGE_TBS = [
  "3082013ea0030201020214171589b45c0c8a618e36d1171945467d03dea44a300a06082a8648ce3d0403023021311f30",
  "1d06035504030c16726367656e2073656c66207369676e656420636572743020170d3735303130313030303030305a18",
  "0f34303936303130313030303030305a3021311f301d06035504030c16726367656e2073656c66207369676e65642063",
  "6572743059301306072a8648ce3d020106082a8648ce3d03010703420004f643297328351b0b7c6f25477125efcdb9ab",
  "0f86443c3615bf6a792ca108f7b77fa4d58da3eaad139ecbf9f266f0a37355e41e2c83a0af86590b788eecafcdf6a352",
  "3050301b0603551d11041430128210776f726b2e6578616d706c652e636f6d303106082b0601050507011f0101ff0422",
  "04200707070707070707070707070707070707070707070707070707070707070707",
].join("");

describe("certificates as rcgen made them", () => {
  test("the self-signed certificate matches rcgen 0.14 byte for byte", async () => {
    const key = keyFromSeed("P-384", "rcgen 0.14 vector");
    const der = await createSelfSigned(certificateParams(NAMES), key, "0.14");
    expect(body(der)).toBe(SELF_TBS);
    const cert = new crypto.X509Certificate(der);
    expect(cert.verify(crypto.createPublicKey(key.privateKey))).toBe(true);
  });

  test("the challenge certificate matches rustls-acme's (rcgen 0.13) byte for byte", async () => {
    const key = keyFromSeed("P-256", "rcgen 0.13 vector");
    const params = certificateParams([NAMES[0] ?? ""]);
    params.customExtensions = [acmeIdentifier(new Uint8Array(32).fill(7))];
    const der = await createSelfSigned(params, key, "0.13");
    expect(body(der)).toBe(CHALLENGE_TBS);
    expect(new crypto.X509Certificate(der).verify(crypto.createPublicKey(key.privateKey))).toBe(true);
  });

  test("rcgen 0.14 marks the names critical only without a subject; 0.13 never does", async () => {
    const key = EcKey.generate("P-256");
    const params = certificateParams(["a.example"]);
    params.distinguishedName = [];
    expect(critical(await createSelfSigned(params, key, "0.14"))).toBe(true);
    expect(critical(await createSelfSigned(params, key, "0.13"))).toBe(false);
    expect(critical(await createSelfSigned(certificateParams(["a.example"]), key, "0.14"))).toBe(false);
  });
});

describe("createSimpleSelfSigned", () => {
  test("makes a P-384 key and a certificate for names and addresses", async () => {
    const pair = await createSimpleSelfSigned(["work.example.com", "203.0.113.7", "localhost", "::1", "127.0.0.1"]);
    expect(pair.key.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
    expect(pair.key.endsWith("\n-----END PRIVATE KEY-----\n")).toBe(true);
    expect(pair.cert.startsWith("-----BEGIN CERTIFICATE-----\n")).toBe(true);
    expect(pair.cert.endsWith("\n-----END CERTIFICATE-----\n")).toBe(true);
    const lines = pair.cert.split("\n").slice(1, -2);
    for (const line of lines.slice(0, -1)) expect(line.length).toBe(64);
    expect(lines.at(-1)?.length ?? 0).toBeLessThanOrEqual(64);

    const key = crypto.createPrivateKey(pair.key);
    expect(key.asymmetricKeyDetails?.namedCurve).toBe("secp384r1");
    expect(pemDer(pair.key).length).toBe(185);
    const cert = new crypto.X509Certificate(pair.cert);
    expect(cert.checkPrivateKey(key)).toBe(true);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.subject).toBe("CN=rcgen self signed cert");
    expect(cert.issuer).toBe("CN=rcgen self signed cert");
    expect(cert.subjectAltName).toBe(
      "DNS:work.example.com, IP Address:203.0.113.7, DNS:localhost, IP Address:0:0:0:0:0:0:0:1, IP Address:127.0.0.1",
    );
    expect([cert.validFromDate.getTime(), cert.validToDate.getTime()]).toEqual([Date.UTC(1975, 0, 1), Date.UTC(4096, 0, 1)]);

    // The serial is SHA-256 of the public point, first 20 bytes, top bit cleared.
    const point = crypto.createPublicKey(key).export({ format: "jwk" });
    const raw = Buffer.concat([
      Buffer.of(4),
      Buffer.from(String(point.x), "base64url"),
      Buffer.from(String(point.y), "base64url"),
    ]);
    const serial = crypto.createHash("sha256").update(raw).digest().subarray(0, 20);
    serial[0] = (serial[0] ?? 0) & 0x7f;
    expect(cert.serialNumber.toLowerCase().replace(/^0+/, "")).toBe(serial.toString("hex").replace(/^0+/, ""));

    const text = await openssl(["x509", "-noout", "-text"], pair.cert);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Signature Algorithm: ecdsa-with-SHA384");
    expect(text.out).toContain("Not Before: Jan  1 00:00:00 1975 GMT");
    expect(text.out).toContain("Not After : Jan  1 00:00:00 4096 GMT");
    expect(text.out).toContain("X509v3 Subject Alternative Name: \n");
    expect(text.out).not.toContain("X509v3 Subject Alternative Name: critical");
    expect(text.out).toContain("NIST CURVE: P-384");
    expect(text.out).toContain("Version: 3 (0x2)");
  });

  test("without names the certificate has no subject alternative names", async () => {
    // rcgen left the extensions field out; the library writes it empty. The server always asks for names
    // (`tls.names` holds 127.0.0.1 and localhost), so no certificate it makes is without one.
    const pair = await createSimpleSelfSigned([]);
    const cert = new Certificate(pemDer(pair.cert));
    expect([cert.altNames(), cert.extensionFlags]).toEqual([undefined, []]);
    expect(tbsTags(new Uint8Array(cert.rawData))).toEqual([0xa0, 0x02, 0x30, 0x30, 0x30, 0x30, 0x30, 0xa3]);
    expect(new crypto.X509Certificate(pair.cert).checkPrivateKey(crypto.createPrivateKey(pair.key))).toBe(true);
  });

  test("a name that is neither an address nor ASCII is refused, as rcgen refused it", async () => {
    await expect(createSimpleSelfSigned(["é.example"])).rejects.toBeInstanceOf(RcgenError);
    expect(() => certificateParams(["é.example"])).toThrow(RcgenError);
    expect(certificateParams(["::ffff:1.2.3.4", "1:2:3:4:5:6:7::"]).subjectAltNames).toEqual([
      { ip: "::ffff:1.2.3.4" },
      { ip: "1:2:3:4:5:6:7:0" },
    ]);
  });
});

/// rcgen 0.13.2's TLS-ALPN-01 challenge certificate, whole and signed, as rustls-acme 0.15.4's `tls_alpn_01` made
/// it: `CertificateParams::new(["work.example.com"])` with `CustomExtension::new_acme_identifier(&[7; 32])`,
/// self-signed with keyFromSeed("P-256", "rcgen 0.13 vector"). Made by the Rust reference oracle
/// (libs/pki/oracle, op "rcgen", rcgen 0.13.2); its TBS is CHALLENGE_TBS.
const RCGEN_CHALLENGE_CERT = [
  "308201983082013ea0030201020214171589b45c0c8a618e36d1171945467d03dea44a300a06082a8648ce3d04030230",
  "21311f301d06035504030c16726367656e2073656c66207369676e656420636572743020170d37353031303130303030",
  "30305a180f34303936303130313030303030305a3021311f301d06035504030c16726367656e2073656c66207369676e",
  "656420636572743059301306072a8648ce3d020106082a8648ce3d03010703420004f643297328351b0b7c6f25477125",
  "efcdb9ab0f86443c3615bf6a792ca108f7b77fa4d58da3eaad139ecbf9f266f0a37355e41e2c83a0af86590b788eecaf",
  "cdf6a3523050301b0603551d11041430128210776f726b2e6578616d706c652e636f6d303106082b0601050507011f01",
  "01ff042204200707070707070707070707070707070707070707070707070707070707070707300a06082a8648ce3d04",
  "03020348003045022100e3be5ccb44b61942cbd1c5b57923b5c0089fc8a91ef324ef9c0450488b0c000002206e46507e",
  "be2f8a7752cda97dbdb43036cadafd6b22b47871a4ed987022531d84",
].join("");

/// The extensions of RCGEN_CHALLENGE_CERT, in order: the names (not critical, one dNSName) and the critical
/// acmeIdentifier with the digest. No key usage, extended key usage or basic constraints.
const RCGEN_CHALLENGE_EXTENSIONS = [
  { oid: "2.5.29.17", critical: false },
  { oid: "1.3.6.1.5.5.7.1.31", critical: true },
];

/// The extensions of a certificate with their values in hex.
function extensionList(der: Uint8Array): { oid: string; critical: boolean; value: string }[] {
  return new Certificate(der).extensions.map((e) => ({ oid: e.type, critical: e.critical, value: Buffer.from(e.value).toString("hex") }));
}

/// What openssl prints of a certificate's names, key usages and basic constraints.
async function usageText(pem: string): Promise<string> {
  return (await openssl(["x509", "-noout", "-ext", "keyUsage,extendedKeyUsage,subjectAltName,basicConstraints"], pem)).out;
}

describe("the TLS-ALPN-01 challenge certificate", () => {
  test("is self-signed for the name with the critical acmeIdentifier extension", async () => {
    const digest = crypto.createHash("sha256").update("token.thumbprint").digest();
    const pair = await createTlsAlpn01Certificate("work.example.com", new Uint8Array(digest));
    const cert = new crypto.X509Certificate(pair.cert);
    expect(cert.subjectAltName).toBe("DNS:work.example.com");
    expect(cert.checkPrivateKey(crypto.createPrivateKey(pair.key))).toBe(true);
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(crypto.createPrivateKey(pair.key).asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    const acme = extensionList(new Uint8Array(cert.raw)).find((e) => e.oid === "1.3.6.1.5.5.7.1.31");
    expect(acme).toEqual({ oid: "1.3.6.1.5.5.7.1.31", critical: true, value: `0420${digest.toString("hex")}` });
  });

  test("has the extensions of rcgen 0.13's challenge certificate", async () => {
    const reference = new Uint8Array(Buffer.from(RCGEN_CHALLENGE_CERT, "hex"));
    expect(body(reference)).toBe(CHALLENGE_TBS);
    const referenceList = extensionList(reference);
    expect(referenceList.map((e) => ({ oid: e.oid, critical: e.critical }))).toEqual(RCGEN_CHALLENGE_EXTENSIONS);
    const pair = await createTlsAlpn01Certificate("work.example.com", new Uint8Array(32).fill(7));
    const ours = extensionList(pemDer(pair.cert));
    expect(ours).toEqual(referenceList);
    // Same SAN (one dNSName, the domain), no key usage, extended key usage or basic constraints.
    const oursText = await usageText(pair.cert);
    expect(oursText).toBe(await usageText(certificatePem(reference)));
    expect(oursText).toBe("X509v3 Subject Alternative Name: \n    DNS:work.example.com\n");
  });

  test("passes a strict validator, as rcgen's does", async () => {
    // OpenSSL does not recognize acmeIdentifier (RFC 8737) and rejects both certificates unless -ignore_critical is set.
    // With that option, both pass the sslserver purpose and strict X.509 checks.
    const pair = await createTlsAlpn01Certificate("work.example.com", new Uint8Array(32).fill(9));
    const reference = certificatePem(new Uint8Array(Buffer.from(RCGEN_CHALLENGE_CERT, "hex")));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x509-"));
    try {
      for (const [name, pem] of [["ours", pair.cert], ["rcgen", reference]] as const) {
        const file = path.join(dir, `${name}.pem`);
        fs.writeFileSync(file, pem);
        const strict = ["verify", "-purpose", "sslserver", "-x509_strict", "-partial_chain", "-CAfile", file];
        const plain = await openssl([...strict, file]);
        expect([name, plain.code, plain.out.includes("unhandled critical extension")]).toEqual([name, 2, true]);
        const ignoring = await openssl([...strict, "-ignore_critical", file]);
        expect([name, ignoring.code, ignoring.out]).toEqual([name, 0, `${file}: OK\n`]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // BoringSSL (the runtime's TLS) completes an acme-tls/1 handshake with it, as a validation server would.
    const server = tls.createServer({ ...pair, ALPNProtocols: ["acme-tls/1"] }, (socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as net.AddressInfo).port;
      const peer = await new Promise<{ alpn: string | false | null; raw: Buffer }>((resolve, reject) => {
        const socket = tls.connect(
          { host: "127.0.0.1", port, servername: "work.example.com", ALPNProtocols: ["acme-tls/1"], rejectUnauthorized: false },
          () => {
            resolve({ alpn: socket.alpnProtocol, raw: socket.getPeerCertificate().raw });
            socket.destroy();
          },
        );
        socket.once("error", reject);
      });
      expect(peer.alpn).toBe("acme-tls/1");
      expect(Buffer.from(peer.raw)).toEqual(Buffer.from(pemDer(pair.cert)));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("the digest must be 32 bytes", async () => {
    expect(() => acmeIdentifier(new Uint8Array(31))).toThrow(RcgenError);
    await expect(createTlsAlpn01Certificate("work.example.com", new Uint8Array(33))).rejects.toBeInstanceOf(RcgenError);
  });
});

describe("keys", () => {
  test("a P-256 or P-384 key gives its point and SPKI; other keys are refused", () => {
    const key = EcKey.generate("P-256");
    expect(key.privateKey.export({ format: "der", type: "pkcs8" }).length).toBe(138);
    expect(key.publicRaw.length).toBe(65);
    expect(Buffer.from(key.spki()).subarray(-65)).toEqual(Buffer.from(key.publicRaw));
    expect(EcKey.from(crypto.createPrivateKey(key.pem())).curve).toBe("P-256");
    expect(EcKey.generate("P-384").publicRaw.length).toBe(97);
    expect(() => EcKey.from(crypto.createPublicKey(key.privateKey))).toThrow(RcgenError);
    const p521 = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-521", ...p521Jwk() }, format: "jwk" });
    expect(() => EcKey.from(p521)).toThrow(RcgenError);
    expect(() => EcKey.from(crypto.generateKeyPairSync("ed25519").privateKey)).toThrow(RcgenError);
    expect(() => EcKey.from(crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey)).toThrow(RcgenError);
  });
});

describe("PEM", () => {
  test("certificates are written with 64-column lines and LF", () => {
    expect(certificatePem(new Uint8Array(60).fill(1))).toBe(
      "-----BEGIN CERTIFICATE-----\nAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB\nAQEBAQEBAQEBAQEB\n-----END CERTIFICATE-----\n",
    );
  });

  test("reads every block and skips text around them and blocks it cannot read", () => {
    const a = "-----BEGIN PRIVATE KEY-----\nAQID\n-----END PRIVATE KEY-----\n";
    const b = "-----BEGIN CERTIFICATE-----\nBAU=\n-----END CERTIFICATE-----\n";
    const blocks = pemBlocks(`junk\n${a}\n${b}trailing`);
    expect(blocks.map((p) => [p.tag, [...p.contents]])).toEqual([
      ["PRIVATE KEY", [1, 2, 3]],
      ["CERTIFICATE", [4, 5]],
    ]);
    expect(pemBlocks("no pem here")).toEqual([]);
    expect(pemBlocks("-----BEGIN A-----\nAQID\n-----END B-----\n")).toEqual([]);
    expect(pemBlocks(`-----BEGIN A-----\nAQ*D\n-----END A-----\n${b}`).map((p) => p.tag)).toEqual(["CERTIFICATE"]);
    expect(pemBlocks("-----BEGIN X-----\nProc-Type: 4\n\nAQID\n-----END X-----\n")[0]?.contents).toEqual(Uint8Array.of(1, 2, 3));
  });

  test("takes the line ends, white space and missing padding rustls took", () => {
    const want = [["X", [1, 2, 3, 4]]];
    for (const text of [
      "-----BEGIN X-----\r\nAQIDBA==\r\n-----END X-----\r\n",
      "-----BEGIN X-----\rAQIDBA==\r-----END X-----\r",
      "  -----BEGIN X-----  \n\t AQID \n\n BA== \t\n-----END X-----\n",
      "-----BEGIN X-----\nAQIDBA\n-----END X-----\n",
    ]) {
      expect([text, pemBlocks(text).map((p) => [p.tag, [...p.contents]])]).toEqual([text, want]);
    }
  });

  test("a block that does not decode is a PemError, as rustls-pki-types refused it", () => {
    for (const lines of ["AQIDB", "AQIDBA=", "AQ==\nAQ=="]) {
      expect(() => pemBlocks(`-----BEGIN X-----\n${lines}\n-----END X-----\n`)).toThrow(PemError);
    }
  });
});

describe("reading certificates", () => {
  test("the version, the extensions, the names and the common names", async () => {
    const params = certificateParams(["Work.example.com", "192.0.2.1", "::ffff:1.2.3.4"]);
    params.customExtensions = [{ oid: [1, 2, 3, 4, 5], critical: true, content: Uint8Array.of(5, 0) }];
    const cert = new Certificate(await createSelfSigned(params, EcKey.generate("P-256"), "0.14"));
    expect(cert.version).toBe(2);
    expect(cert.extensionFlags).toEqual([
      { oid: "2.5.29.17", critical: false },
      { oid: "1.2.3.4.5", critical: true },
    ]);
    expect(cert.altNames()).toEqual([
      { kind: "dns", value: "Work.example.com" },
      { kind: "ip", value: "192.0.2.1" },
      { kind: "ip", value: "::ffff:102:304" },
    ]);
    expect(cert.commonNames("subject")).toEqual(["rcgen self signed cert"]);
    expect(cert.commonNames("issuer")).toEqual(["rcgen self signed cert"]);
  });

  test("names as x509-parser read them: UTF-8 DNS names, none without exactly one SAN extension", async () => {
    const key = EcKey.generate("P-256");
    const params = certificateParams([]);
    params.customExtensions = [
      { oid: [2, 5, 29, 17], critical: false, content: dnsNames(Buffer.from("é.example"), Uint8Array.of(0xff, 0x61), Buffer.from("b.example")) },
    ];
    const one = new Certificate(await createSelfSigned(params, key, "0.14"));
    expect(one.altNames()).toEqual([
      { kind: "dns", value: "é.example" },
      { kind: "dns", value: "b.example" },
    ]);
    params.customExtensions.push({ oid: [2, 5, 29, 17], critical: false, content: dnsNames(Buffer.from("c.example")) });
    expect(new Certificate(await createSelfSigned(params, key, "0.14")).altNames()).toBeUndefined();
    params.customExtensions = [{ oid: [2, 5, 29, 17], critical: false, content: Uint8Array.of(0x04, 0x00) }];
    expect(new Certificate(await createSelfSigned(params, key, "0.14")).altNames()).toBeUndefined();
    params.customExtensions = [];
    expect(new Certificate(await createSelfSigned(params, key, "0.14")).altNames()).toBeUndefined();
  });

  test("a v1 certificate reads as version 0; trailing bytes are refused unless read as x509-parser did; junk does not parse", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x509-"));
    try {
      const key = path.join(dir, "key.pem");
      fs.writeFileSync(key, EcKey.generate("P-256").pem());
      const req = await openssl(["req", "-new", "-key", key, "-subj", "/CN=v1.example.com", "-out", path.join(dir, "req.pem")]);
      expect(req.code).toBe(0);
      const v1 = await openssl(["x509", "-req", "-in", path.join(dir, "req.pem"), "-signkey", key, "-days", "1"]);
      const cert = new Certificate(pemDer(v1.out));
      expect([cert.version, cert.extensionFlags, cert.altNames(), cert.commonNames("subject")]).toEqual([0, [], undefined, ["v1.example.com"]]);
      const der = pemDer(v1.out);
      expect(() => new Certificate(Uint8Array.from([...der, 0]))).toThrow();
      expect(Certificate.first(Uint8Array.from([...der, 0, 0])).rawData).toEqual(new Certificate(der).rawData);
      expect(() => Certificate.first(der.subarray(0, 50))).toThrow();
      expect(() => new Certificate(der.subarray(0, 50))).toThrow();
      expect(() => new Certificate(new TextEncoder().encode("junk"))).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validity is written as UTCTime up to 2049 and GeneralizedTime after", async () => {
    const params = certificateParams(["a.example"]);
    params.notBefore = Date.UTC(2049, 11, 31, 23, 59, 59);
    params.notAfter = Date.UTC(2050, 0, 1);
    const der = await createSelfSigned(params, EcKey.generate("P-256"), "0.14");
    const cert = new Certificate(der);
    expect([cert.notBefore.getTime(), cert.notAfter.getTime()]).toEqual([params.notBefore, params.notAfter]);
    const tbs = elements(der)[0]?.valueBeforeDecodeView ?? new Uint8Array();
    const validity = elements(tbs)[4]?.valueBeforeDecodeView ?? new Uint8Array();
    expect(elements(validity).map((t) => t.valueBeforeDecodeView[0])).toEqual([0x17, 0x18]);
  });
});
