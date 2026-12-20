// Certificate tests check compatibility with `@peculiar/x509`, pkijs, OpenSSL and p12-keystore.
// They compare rcgen's to-be-signed bytes and PKCS#12 files written by p12-keystore 0.4.3 in v0.2.5.
// New files are opened by OpenSSL and p12-keystore. Admin uploads are checked against v0.2.5 acceptance.
//
// `cert.fixtures.json` holds outputs shipped by the Rust crates in v0.2.5.
// It contains rcgen certificates for fixed keys and dates, x509-parser text, and PKCS#12 files from p12-keystore.
// Those files include the leaf certificate and private key.
//
// OpenSSL checks run when OpenSSL 3 is on the PATH.
//
// p12-keystore checks run when `OMZ_TEST_P12_ORACLE` names an executable that accepts JSON lines.
// Requests have the form `{"op":"p12leaf","p12":<hex>,"pass":..,"id":n}`.
// Responses have the form `{"id":n,"r":{"ok":bool,"alias":..,"der":<hex>,"key":<hex>}}`.
// The expected result comes from `KeyStore::from_pkcs12` (Relaxed).

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { afterAll, beforeAll, describe as group, expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

import type { AppState } from "../../core/index.ts";
import fixtures from "./cert.fixtures.json" with { type: "json" };

const { describe, leaf, openPkcs12, replace, selfSigned, signingCertificate } = await import("./cert.ts");
// After cert.ts, which loads the metadata polyfill @peculiar/x509 needs.
const x509 = await import("@peculiar/x509");

/** An OpenSSL 3 command line (the corpus recipe needs its `-legacy` provider), or `null`. */
const OPENSSL = ((): string | null => {
  const path = Bun.which("openssl");
  const version = path === null ? "" : Bun.spawnSync([path, "version"], { stdout: "pipe", timeout: 10_000 }).stdout.toString();
  return version.startsWith("OpenSSL 3.") ? path : null;
})();
const ORACLE = process.env.OMZ_TEST_P12_ORACLE ?? "";
const P256 = { name: "ECDSA", namedCurve: "P-256" };

const hex = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(new Uint8Array(bytes)).toString("hex");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(text, "base64"));

/** The error body of a rejected promise or throwing call: `{ status, code, message }`. */
async function failure(run: () => unknown): Promise<{ status: number; code: string; message: string } | null> {
  try {
    await run();
  } catch (error) {
    const body = (error as { body(): { error: { code: string; message: string } } }).body();
    return { status: (error as { status(): number }).status(), ...body.error };
  }
  return null;
}

/** The TBSCertificate bytes of a certificate. */
function tbs(der: ArrayBuffer | Uint8Array): string {
  const cert = asn1js.fromBER(new Uint8Array(der).slice().buffer).result as asn1js.Sequence;
  return hex((cert.valueBlock.value[0] as asn1js.Sequence).valueBeforeDecodeView);
}

/** A PKCS#8 key in one normal form, so keys written by different tools compare. */
function normalKey(key: Uint8Array | string): string {
  const object = typeof key === "string" ? createPrivateKey(key) : createPrivateKey({ key: Buffer.from(key), format: "der", type: "pkcs8" });
  return hex(object.export({ type: "pkcs8", format: "der" }));
}

interface OracleAnswer {
  ok: boolean;
  alias?: string;
  der?: string;
  key?: string;
  message?: string;
}

/** p12-keystore 0.4.3 opening each file, through the oracle program. */
function p12keystore(files: { p12: Uint8Array; pass: string }[]): OracleAnswer[] {
  const input = files.map((f, id) => JSON.stringify({ op: "p12leaf", p12: hex(f.p12), pass: f.pass, id })).join("\n");
  const run = Bun.spawnSync([ORACLE], { stdin: Buffer.from(`${input}\n`), stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  if (run.exitCode !== 0) throw new Error(`oracle: ${run.stderr.toString()}`);
  const answers = new Map<number, OracleAnswer>();
  for (const line of run.stdout.toString().trim().split("\n")) {
    const { id, r } = JSON.parse(line) as { id: number; r: OracleAnswer };
    answers.set(id, r);
  }
  return files.map((_, id) => answers.get(id) as OracleAnswer);
}

function openssl(args: string[], cwd: string): string {
  const run = Bun.spawnSync([OPENSSL as string, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (run.exitCode !== 0) throw new Error(`openssl ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString() + run.stderr.toString();
}

/** Our reading of a file: the first private key chain, or the refusal. */
async function ours(p12: Uint8Array, pass: string): Promise<OracleAnswer> {
  try {
    const der = await leaf(p12, pass);
    const first = (await openPkcs12(p12, pass))[0];
    return { ok: true, alias: first?.alias ?? "", der: hex(der), key: hex(first?.key ?? new Uint8Array()) };
  } catch (error) {
    return { ok: false, message: (error as { body(): { error: { message: string } } }).body().error.message };
  }
}

group("cert", () => {
  test("a self signed certificate opens with its passphrase and names the server", async () => {
    const now = new Date(Date.UTC(2026, 11, 16, 12, 0, 0));
    const p12 = await selfSigned("Example Sign", "pass-1", now);
    const der = await leaf(p12, "pass-1");
    const cert = describe("self_signed", der);
    expect(cert.source).toBe("self_signed");
    expect(cert.subject).toContain("CN=Example Sign");
    expect(cert.subject).toBe(cert.issuer);
    expect(cert.not_after.startsWith("2036-12-16")).toBe(true);
    expect(cert.sha256.length).toBe(64);
    expect((await failure(() => leaf(p12, "pass-2")))?.code).toBe("sign_invalid");
    expect(await failure(() => leaf(new TextEncoder().encode("not a p12"), "x"))).not.toBeNull();
    // A new key each time.
    expect(Buffer.compare(await selfSigned("Example Sign", "pass-1", now), p12)).not.toBe(0);
  });

  test("the signing certificate has rcgen's to-be-signed bytes and x509-parser's text", async () => {
    for (const fixture of fixtures.certificates) {
      const pkcs8 = fromBase64(fixture.pkcs8);
      const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, P256, true, ["sign"]);
      const spki = createPublicKey(createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" }));
      const publicKey = await crypto.subtle.importKey("spki", spki.export({ type: "spki", format: "der" }), P256, true, ["verify"]);
      const cert = await signingCertificate(fixture.name, { privateKey, publicKey }, new Date(fixture.now));
      const rcgen = fromBase64(fixture.rcgen);
      expect(tbs(cert.rawData)).toBe(tbs(rcgen));
      expect(await cert.verify({ signatureOnly: true }, crypto)).toBe(true);
      for (const der of [rcgen, new Uint8Array(cert.rawData)]) {
        const { subject, issuer, not_after } = describe("self_signed", der);
        expect({ subject, issuer, not_after }).toEqual(fixture.describe);
      }
    }
  });

  test("names read as x509-parser displayed them", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    for (const { der, text } of fixtures.names) {
      const name = new x509.Name(fromBase64(der));
      const cert = await x509.X509CertificateGenerator.create(
        { subject: name, issuer: name, publicKey: keys.publicKey, signingKey: keys.privateKey, serialNumber: "01" },
        crypto,
      );
      expect(hex(cert.subjectName.toArrayBuffer())).toBe(hex(fromBase64(der)));
      expect(describe("custom", new Uint8Array(cert.rawData)).subject).toBe(text);
    }
  });

  test("a certificate reads as x509-parser read it: bytes after it are ignored, junk is refused", async () => {
    const der = await leaf(await selfSigned("Example Sign", "p", new Date()), "p");
    const trailing = new Uint8Array([...der, 0, 0]);
    expect(describe("custom", trailing).subject).toBe(describe("custom", der).subject);
    expect(describe("custom", trailing).sha256).toBe(sha256(trailing));
    const junk = await failure(() => describe("custom", new TextEncoder().encode("junk")));
    expect(junk?.status).toBe(422);
    expect(junk?.code).toBe("sign_invalid");
    expect(junk?.message.startsWith("the certificate does not parse: ")).toBe(true);
  });

  test("every PKCS#12 v0.2.5 wrote opens with its passphrase, with the same leaf, key and alias", async () => {
    for (const file of fixtures.v025) {
      const p12 = fromBase64(file.p12);
      expect(sha256(await leaf(p12, file.passphrase))).toBe(file.leaf_sha256);
      const [first] = await openPkcs12(p12, file.passphrase);
      expect(first?.alias).toBe(file.alias);
      expect(sha256(first?.key ?? new Uint8Array())).toBe(file.key_sha256);
      const wrong = await failure(() => leaf(p12, `${file.passphrase}x`));
      expect(wrong?.status).toBe(422);
      expect(wrong?.message.startsWith("the certificate does not open: ")).toBe(true);
    }
  });

  test.skipIf(OPENSSL === null)("a new PKCS#12 opens in OpenSSL with the same leaf, key and alias", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-sign-cert-"));
    try {
      for (const pass of ["0123456789abcdef0123456789abcdef0123456789abcdef", "pässwörd"]) {
        const p12 = await selfSigned("Example Sign", pass, new Date());
        writeFileSync(join(dir, "new.p12"), p12);
        const info = openssl(["pkcs12", "-info", "-nodes", "-passin", `pass:${pass}`, "-in", "new.p12"], dir);
        expect(info).toContain("MAC: sha256, Iteration 10000");
        const pbes2 = "PBES2, PBKDF2, AES-256-CBC, Iteration 10000, PRF hmacWithSHA256";
        expect(info.split(pbes2).length - 1).toBe(2);
        expect(info).toContain("friendlyName: CN=Example Sign, O=Example Sign");
        expect(info).toMatch(/Bag Attributes\n {4}friendlyName: signing\n {4}localKeyID: /);
        const [first] = await openPkcs12(p12, pass);
        const certPem = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/.exec(info)?.[0] ?? "";
        expect(hex(x509.PemConverter.decodeFirst(certPem))).toBe(hex(await leaf(p12, pass)));
        const keyPem = /-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----/.exec(info)?.[0] ?? "";
        expect(normalKey(keyPem)).toBe(normalKey(first?.key ?? new Uint8Array()));
        expect(first?.alias).toBe("signing");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(ORACLE === "")("a new PKCS#12 opens in p12-keystore 0.4.3 with the same leaf, key and alias", async () => {
    const files: { p12: Uint8Array; pass: string }[] = [];
    const made = [
      ["Example Sign", "0123456789abcdef0123456789abcdef0123456789abcdef"],
      ["Example Sign", "pässwörd"],
      ["Ünïcode Sign, Inc. + Co", ""],
    ];
    for (const [name, pass] of made as [string, string][]) {
      files.push({ p12: await selfSigned(name, pass, new Date()), pass });
    }
    const answers = p12keystore(files);
    for (const [i, file] of files.entries()) {
      const [first] = await openPkcs12(file.p12, file.pass);
      expect(answers[i]).toEqual({ ok: true, alias: "signing", der: hex(await leaf(file.p12, file.pass)), key: hex(first?.key ?? new Uint8Array()) });
    }
  });

  test("a PKCS#12 that asks for more than a million MAC rounds is refused before they run", async () => {
    const p12 = await selfSigned("Example Sign", "p", new Date());
    const pfx = pkijs.PFX.fromBER(p12.slice().buffer);
    (pfx.macData as pkijs.MacData).iterations = 1_000_001;
    const costly = await failure(() => leaf(new Uint8Array(pfx.toSchema().toBER()), "p"));
    expect(costly?.status).toBe(422);
    expect(costly?.message).toStartWith("the certificate does not open");
  });

  test("p12_base64 is strict base64, refused with sign_invalid before anything is kept", async () => {
    const app = {} as AppState;
    for (const text of ["QUJ D", "QR==", "QUJ", "QUI=\nQUI=", "Zm9v!"]) {
      const refused = await failure(() => replace(app, text, "x"));
      expect(refused?.status).toBe(422);
      expect(refused?.code).toBe("sign_invalid");
      expect(refused?.message.startsWith("p12_base64 is not base64: ")).toBe(true);
    }
    // Surrounding whitespace is trimmed, then the bytes must open.
    const junk = await failure(() => replace(app, "  bm90IGEgcDEy\n", "x"));
    expect(junk?.message.startsWith("the certificate does not open: ")).toBe(true);
  });
});

/**
 * OpenSSL 3 fixtures cover PKCS#12 uploads with valid and invalid passphrases, plus damaged files.
 * `alias` is the first key chain name from p12-keystore 0.4.3. A `null` alias means the file is refused.
 * v0.2.5 refused a file with bytes after the PFX. pkijs reads it.
 */
const RICH = "C=US, ST=Texas, L=Austin, O=Example, Inc., OU=Ops + OU=Sec, CN=rich.example.com, Email=ops@example.com";
const SELF = "CN=self.example.com";
const UPLOADS: { name: string; cert?: string; key?: string; pass?: string; args?: string[]; alias: string | null }[] = [
  { name: "aes-p256", alias: SELF },
  { name: "aes-rsa", cert: "ss-rsa", key: "rsa2048", alias: "CN=selfrsa.example.com" },
  { name: "aes-ed25519", cert: "ss-ed25519", key: "ed25519", alias: "CN=selfed.example.com" },
  { name: "aes-chain", cert: "leaf-p256", args: ["-certfile", "ca.pem"], alias: "CN=work.example.com" },
  { name: "aes-named", args: ["-name", "My Signing Key"], alias: "My Signing Key" },
  { name: "legacy-p256", args: ["-legacy"], alias: null },
  { name: "legacy-rsa", cert: "ss-rsa", key: "rsa2048", args: ["-legacy"], alias: null },
  { name: "nomac-p256", args: ["-nomac"], alias: SELF },
  { name: "empty-pass", pass: "", alias: SELF },
  { name: "sha1mac", args: ["-macalg", "sha1"], alias: SELF },
  { name: "sha512mac", args: ["-macalg", "sha512"], alias: SELF },
  { name: "aes128", args: ["-keypbe", "AES-128-CBC", "-certpbe", "AES-128-CBC"], alias: SELF },
  { name: "nocertenc", args: ["-certpbe", "NONE"], alias: SELF },
  { name: "nokeyenc", args: ["-keypbe", "NONE"], alias: SELF },
  { name: "noenc", args: ["-keypbe", "NONE", "-certpbe", "NONE"], alias: SELF },
  { name: "iter1", args: ["-iter", "1"], alias: SELF },
  { name: "unicode-pass", pass: "pässwörd", alias: SELF },
  { name: "utf8-subject", cert: "utf8-subject", alias: "CN=café.example.com, O=Müller GmbH" },
  { name: "rich-subject", cert: "rich-subject", alias: RICH },
  { name: "nokeys", key: "", alias: null },
  { name: "nocerts", cert: "", alias: null },
  { name: "costly-nomac", args: ["-iter", "1000001", "-nomac"], alias: null },
];

group.skipIf(OPENSSL === null)("cert uploads written by OpenSSL", () => {
  let dir = "";
  const cases: { name: string; p12: Uint8Array; pass: string; alias: string | null; cert: string; key: string }[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omz-sign-uploads-"));
    const run = (...args: string[]): string => openssl(args, dir);
    run("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "p256.pem");
    run("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "ca.key");
    run("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "rsa2048.pem");
    run("genpkey", "-algorithm", "ED25519", "-out", "ed25519.pem");
    const self = (name: string, key: string, subject: string, ...more: string[]): string =>
      run("req", "-x509", "-new", "-key", `${key}.pem`, "-subj", subject, "-days", "365", "-out", `${name}.pem`, ...more);
    self("ss-p256", "p256", "/CN=self.example.com");
    self("ss-rsa", "rsa2048", "/CN=selfrsa.example.com");
    self("ss-ed25519", "ed25519", "/CN=selfed.example.com");
    self("utf8-subject", "p256", "/CN=café.example.com/O=Müller GmbH", "-utf8");
    self("rich-subject", "p256", "/C=US/ST=Texas/L=Austin/O=Example, Inc./OU=Ops+OU=Sec/CN=rich.example.com/emailAddress=ops@example.com");
    run("req", "-x509", "-new", "-key", "ca.key", "-subj", "/CN=Test Root CA/O=Example Org", "-days", "365", "-out", "ca.pem");
    run("req", "-new", "-key", "p256.pem", "-subj", "/CN=work.example.com", "-out", "leaf.csr");
    run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "1001", "-days", "365", "-out", "leaf-p256.pem");
    for (const upload of UPLOADS) {
      const cert = upload.cert ?? "ss-p256";
      const key = upload.key ?? "p256";
      const pass = upload.pass ?? "secret";
      const inputs = [...(cert === "" ? ["-nocerts"] : ["-in", `${cert}.pem`]), ...(key === "" ? ["-nokeys"] : ["-inkey", `${key}.pem`])];
      run("pkcs12", "-export", ...inputs, "-passout", `pass:${pass}`, "-out", `${upload.name}.p12`, ...(upload.args ?? []));
      const p12 = new Uint8Array(readFileSync(join(dir, `${upload.name}.p12`)));
      const certPem = cert === "" ? "" : readFileSync(join(dir, `${cert}.pem`), "utf8");
      const keyPem = key === "" ? "" : readFileSync(join(dir, `${key}.pem`), "utf8");
      cases.push({ name: upload.name, p12, pass, alias: upload.alias, cert: certPem, key: keyPem });
      cases.push({ name: `${upload.name}/wrong-pass`, p12, pass: `${pass}x`, alias: null, cert: certPem, key: keyPem });
    }
    const good = cases[0] as (typeof cases)[number];
    const junk = (name: string, p12: Uint8Array): void => {
      cases.push({ name, p12, pass: good.pass, alias: null, cert: "", key: "" });
    };
    junk("junk/empty", new Uint8Array());
    junk("junk/text", new TextEncoder().encode("not a p12"));
    junk("junk/cert-der", new Uint8Array(x509.PemConverter.decodeFirst(good.cert)));
    junk("junk/truncated", good.p12.subarray(0, good.p12.length - 40));
    const flipped = new Uint8Array(good.p12);
    flipped[flipped.length - 10] = (flipped[flipped.length - 10] ?? 0) ^ 0xff;
    junk("junk/mac-flipped", flipped);
  });

  afterAll(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  test("each upload opens or is refused as v0.2.5 did, with the same leaf, key and alias", async () => {
    for (const c of cases) {
      const got = await ours(c.p12, c.pass);
      if (c.alias === null) {
        expect({ name: c.name, ok: got.ok }).toEqual({ name: c.name, ok: false });
        continue;
      }
      expect({ name: c.name, ok: got.ok, alias: got.alias }).toEqual({ name: c.name, ok: true, alias: c.alias });
      expect(got.der).toBe(hex(x509.PemConverter.decodeFirst(c.cert)));
      expect(normalKey(Buffer.from(got.key ?? "", "hex"))).toBe(normalKey(c.key));
    }
    const refusals = await Promise.all(cases.filter((c) => c.alias === null).map((c) => failure(() => leaf(c.p12, c.pass))));
    for (const refusal of refusals) {
      expect(refusal?.status).toBe(422);
      expect(refusal?.code).toBe("sign_invalid");
    }
    const noKey = cases.filter((c) => c.name === "nokeys" || c.name === "nocerts");
    for (const c of noKey) expect((await ours(c.p12, c.pass)).message).toBe("the file holds no private key");
    const costly = cases.find((c) => c.name === "costly-nomac") as (typeof cases)[number];
    expect((await ours(costly.p12, costly.pass)).message).toStartWith("the certificate does not open");
  });

  test("a PFX with bytes after it opens, where v0.2.5 refused it (release notes)", async () => {
    const good = cases[0] as (typeof cases)[number];
    const trailing = new Uint8Array([...good.p12, 0, 0]);
    expect((await ours(trailing, good.pass)).alias).toBe(SELF);
  });

  test.skipIf(ORACLE === "")("p12-keystore 0.4.3 gives the same answers", async () => {
    const files = [...cases, { name: "junk/trailing", p12: new Uint8Array([...(cases[0]?.p12 ?? []), 0, 0]), pass: "secret" }];
    const answers = p12keystore(files);
    for (const [i, file] of files.entries()) {
      const rust = answers[i] as OracleAnswer;
      const got = await ours(file.p12, file.pass);
      if (file.name === "junk/trailing") {
        expect([rust.ok, got.ok]).toEqual([false, true]);
      } else if (rust.ok) {
        expect({ name: file.name, ...got }).toEqual({ name: file.name, ok: true, alias: rust.alias, der: rust.der, key: rust.key });
      } else {
        expect({ name: file.name, ok: got.ok }).toEqual({ name: file.name, ok: false });
      }
    }
  });
});
