import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config } from "../../core/index.ts";
import type { Base } from "./enroll.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { codeHash, command, loopback, newCode, pin, reachable, script, spkiPin } = await import("./enroll.ts");

function run(args: string[], stdin?: string): { ok: boolean; stdout: string } {
  const done = Bun.spawnSync(args, { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), timeout: 30_000 });
  return { ok: done.exitCode === 0, stdout: done.stdout.toString() };
}

// The certificate file the pin is read from, in the shapes v0.2.5 accepted or refused. Each case here reads
// the same as v0.2.5 (rustls-pki-types + x509-parser): refused, or accepted with the same pin.
// P-256 certificates: A and B are 390 bytes (base64 without padding), C is 389 (ends in "=").
const A_DER =
  "MIIBgjCCASegAwIBAgIUdWnOjM9t5Hr579kh/NwXTD/wEJ8wCgYIKoZIzj0EAwIwFjEUMBIGA1UEAwwLMjAzLjAuMTEzLjcwHhcNMjYxMjE5MjIwNDM3WhcNMjYxMjIwMjIwNDM3WjAWMRQwEgYDVQQDDAsyMDMuMC4xMTMuNzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABN8s/qcLPLElsykd1ADXdWdFUKfhfKtYCMp7sD1/CAAcdDFYYvQDUUlo4RXhmrAEj9S46REAekxYf8b1WtNkLxWjUzBRMB0GA1UdDgQWBBRdg1PKBHvkskbNX4G53c+k+k3hBjAfBgNVHSMEGDAWgBRdg1PKBHvkskbNX4G53c+k+k3hBjAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQDZsrMFnZSWivsfiRBjlgfmJkuErD9joiWw4LXPXSLLrQIhAOvus6xoQmARSGD3bPmh1Hwra1tq0nehQUt34RlBk8QF";
const B_DER =
  "MIIBgjCCASegAwIBAgIUJwKKtXovDbSdw5vW50CUfVJ3UkcwCgYIKoZIzj0EAwIwFjEUMBIGA1UEAwwLMjAzLjAuMTEzLjcwHhcNMjYxMjE5MjIwNDM3WhcNMjYxMjIwMjIwNDM3WjAWMRQwEgYDVQQDDAsyMDMuMC4xMTMuNzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABK08UVQcRLdJox0SC0SwCUGSI27JJXcBxCde5q2lazdBl/LYQSH19t47eGqYSNv4K92Uo3cpV8ViUdYQN83j9jqjUzBRMB0GA1UdDgQWBBRA0f9NCCP+D3e/T6EqwAREs4czCDAfBgNVHSMEGDAWgBRA0f9NCCP+D3e/T6EqwAREs4czCDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQC+A3zbMuPrkWALbaVnOj8FMnHE6JbozrBJM4mGcVxP5AIhAKhviuHbvqdLEXBpkD1n7ZtRi835Qaz7Rf7iqjN589Mw";
const C_DER =
  "MIIBgTCCASegAwIBAgIUBhpXXq86eT4YMPXtSj3cEkFBlN0wCgYIKoZIzj0EAwIwFjEUMBIGA1UEAwwLMjAzLjAuMTEzLjcwHhcNMjYxMjE5MjIwNDM2WhcNMjYxMjIwMjIwNDM2WjAWMRQwEgYDVQQDDAsyMDMuMC4xMTMuNzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABGAZKigzVg9OGTFWgRsGC6BFXSHmyZi0qKnVB1Pkdt9HseHewEyPmHRGWss4b4dVwnHjuClZPTncD+fFdws5zRKjUzBRMB0GA1UdDgQWBBQngX0QnO9VhDZaiSQ0I0xMHUfWyzAfBgNVHSMEGDAWgBQngX0QnO9VhDZaiSQ0I0xMHUfWyzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQC9Oc5aQqUsB0HjKkI8agrXK4memJPSwc7cg0n6Q0nYhwIgI91FBF6Tp+R2n6I+JmvehaHGihGKkxgMJ2aDTDSkKC8=";
// `openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`.
const PIN_A = "sha256//w2KEHHOEgkE6AplUgpZB9pa6miQ1TbDSeRL2lXFaUug=";
const PIN_C = "sha256//zy/HuVj4wLicKHpFdRiUKZEudPdKPMV5rJS8dILfz7E=";
const lines = (b64: string): string => b64.replace(/(.{64})/g, "$1\n").replace(/\n$/, "");
const block = (label: string, body: string): string => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
const A = lines(A_DER);
const CERT_A = block("CERTIFICATE", A);
const CERT_B = block("CERTIFICATE", lines(B_DER));

/** `pin` of a server whose certificate file holds `content`: the pin, or null when it is refused. */
function pinOf(content: string | Buffer): string | null {
  const dir = mkdtempSync(join(tmpdir(), "omz-proxmox-pem-"));
  try {
    writeFileSync(join(dir, "cert.pem"), content);
    const config = Config.default();
    config.tlsCert = join(dir, "cert.pem");
    try {
      return pin(config);
    } catch {
      return null;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("enroll", () => {
  test("codes are two groups of five and forgive how they are typed", () => {
    const code = newCode();
    expect(code.length).toBe(11);
    expect(code[5]).toBe("-");
    expect([...code].every((c) => c === "-" || /^[0-9A-Z]$/.test(c))).toBe(true);
    expect(newCode()).not.toBe(code);
    expect(codeHash("01ABC-DEFGH")).toEqual(codeHash(" oiabc defgh "));
    expect(codeHash("01ABC-DEFGH")).toEqual(codeHash("0LABCDEFGH"));
    expect(codeHash("01ABC-DEFGH")).not.toEqual(codeHash("01ABC-DEFGJ"));
  });

  test("the command exits non-zero and runs nothing when the script cannot be fetched", () => {
    // Port 9 on loopback refuses at once: curl fails, so bash must not run an empty script and exit 0.
    const line = command({ url: "https://127.0.0.1:9", pin: "sha256//q83vEQ==" }, "ABCDE-12345");
    const shell = Bun.spawnSync(["bash", "-c", `${line}; echo "ran:$?"`], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    const out = new TextDecoder().decode(shell.stdout);
    expect(out.trim()).toMatch(/^ran:[1-9][0-9]*$/);
  });

  test("the command pins the server only without a trusted certificate", () => {
    const pinned: Base = { url: "https://203.0.113.7:7443", pin: "sha256//q83vEQ==" };
    expect(command(pinned, "ABCDE-12345")).toBe(
      `s=$(curl -fsSLk --pinnedpubkey 'sha256//q83vEQ==' https://203.0.113.7:7443/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh ABCDE-12345`,
    );
    const trusted: Base = { url: "https://work.example.com", pin: null };
    expect(command(trusted, "ABCDE-12345")).toBe(
      `s=$(curl -fsSL https://work.example.com/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh ABCDE-12345`,
    );
    const text = script(pinned);
    expect(text).toContain("OMZ_URL='https://203.0.113.7:7443'");
    expect(text).toContain("OMZ_PIN='sha256//q83vEQ=='");
    expect(script(trusted)).toContain("OMZ_PIN=''");
    expect(text).not.toContain("@OMZ_");
  });

  test("the script is the crate's enroll.sh with only the two placeholders filled", () => {
    const original = readFileSync(join(import.meta.dir, "enroll.sh"), "utf8");
    const base: Base = { url: "https://203.0.113.7:7443", pin: "sha256//q83vEQ==" };
    expect(script(base)).toBe(
      original.replaceAll("@OMZ_URL@", base.url).replaceAll("@OMZ_PIN@", "sha256//q83vEQ=="),
    );
  });

  test("the script is valid bash", () => {
    const base: Base = { url: "https://203.0.113.7:7443", pin: null };
    expect(run(["bash", "-n", "-c", script(base)]).ok).toBe(true);
  });

  test("named addresses get the server port unless they carry one", () => {
    const cases: [string, string][] = [
      ["10.0.0.5", "10.0.0.5:7443"],
      [" 10.0.0.5:8443 ", "10.0.0.5:8443"],
      ["omz.lan", "omz.lan:7443"],
      ["omz.lan:443", "omz.lan:443"],
      ["fd00::5", "[fd00::5]:7443"],
      ["[fd00::5]", "[fd00::5]:7443"],
      ["[fd00::5]:9000", "[fd00::5]:9000"],
    ];
    for (const [typed, wanted] of cases) {
      expect(reachable(typed, 7443)).toBe(wanted);
    }
    for (const bad of ["127.0.0.1", "localhost:7443", "a b", "", "x/y"]) {
      expect(() => reachable(bad, 7443)).toThrow();
    }
  });

  test("loopback hosts are not given to other machines", () => {
    for (const host of ["127.0.0.1:7443", "localhost", "[::1]:7443", "LOCALHOST:1"]) {
      expect(loopback(host)).toBe(true);
    }
    for (const host of ["203.0.113.7:7443", "work.example.com", "[2001:db8::1]:7443"]) {
      expect(loopback(host)).toBe(false);
    }
  });

  test("the pin is the public key hash curl checks", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-proxmox-pin-"));
    const keyFile = join(dir, "key.pem");
    // A P-256 key with a compressed public point.
    // The pin hashes the certificate's raw SPKI, as curl does, not a re-encoded uncompressed key.
    const compressed = (): string[] => {
      expect(run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyFile]).ok).toBe(true);
      expect(run(["openssl", "ec", "-in", keyFile, "-conv_form", "compressed", "-out", keyFile]).ok).toBe(true);
      return ["-key", keyFile];
    };
    const keys: (() => string[])[] = [
      () => ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-keyout", keyFile],
      () => ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-384", "-keyout", keyFile],
      () => ["-newkey", "rsa:2048", "-keyout", keyFile],
      () => ["-newkey", "ed25519", "-keyout", keyFile],
      // Keys a re-encoding X.509 reader may refuse or change; the raw SPKI hash pins them all.
      compressed,
      () => ["-newkey", "rsa-pss", "-pkeyopt", "rsa_keygen_bits:2048", "-keyout", keyFile],
      () => ["-newkey", "ed448", "-keyout", keyFile],
    ];
    try {
      for (const key of keys) {
        const made = run([
          "openssl",
          "req",
          "-x509",
          "-nodes",
          "-subj",
          "/CN=203.0.113.7",
          "-days",
          "1",
          ...key(),
          "-out",
          join(dir, "cert.pem"),
        ]);
        expect(made.ok).toBe(true);
        const pem = readFileSync(join(dir, "cert.pem"), "utf8");
        const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
        const ours = spkiPin(der);
        const config = Config.default();
        config.tlsCert = join(dir, "cert.pem");
        expect(pin(config)).toBe(ours);
        const theirs = run(
          [
            "sh",
            "-c",
            "openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64",
          ],
          pem,
        );
        expect(theirs.ok).toBe(true);
        expect(ours).toBe(`sha256//${theirs.stdout.trim()}`);
        if (key === compressed) {
          // 59 bytes: the SPKI really holds the 33-byte compressed point (91 bytes when uncompressed).
          const spki = run(
            ["sh", "-c", "openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | wc -c"],
            pem,
          );
          expect(spki.stdout.trim()).toBe("59");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a PEM certificate file pins its certificate", () => {
    expect(pinOf(CERT_A)).toBe(PIN_A);
    expect(spkiPin(Buffer.from(A_DER, "base64"))).toBe(PIN_A);
  });

  test("the first certificate of several is pinned", () => {
    expect(pinOf(CERT_A + CERT_B)).toBe(PIN_A);
  });

  test("CRLF and CR-only line ends read the same", () => {
    expect(pinOf(CERT_A.replaceAll("\n", "\r\n"))).toBe(PIN_A);
    expect(pinOf(CERT_A.replaceAll("\n", "\r"))).toBe(PIN_A);
  });

  test("text around the blocks and a key block before the certificate are skipped", () => {
    expect(pinOf(`subject=CN = 203.0.113.7\n${CERT_A}trailing words\n`)).toBe(PIN_A);
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
    expect(pinOf(`${key as string}${CERT_A}`)).toBe(PIN_A);
  });

  test("a body without its base64 padding is read", () => {
    expect(pinOf(block("CERTIFICATE", lines(C_DER).replace(/=+$/, "")))).toBe(PIN_C);
  });

  test("files without a CERTIFICATE block are refused", () => {
    expect(pinOf("")).toBeNull();
    expect(pinOf(Buffer.from(A_DER, "base64"))).toBeNull();
    expect(pinOf(block("TRUSTED CERTIFICATE", A))).toBeNull();
    expect(pinOf(block("X509 CERTIFICATE", A))).toBeNull();
    expect(pinOf("-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n")).toBeNull();
    expect(pinOf(`-----BEGIN CERTIFICATE-----\n${A}\n`)).toBeNull();
  });

  test("bad base64 in the certificate block is refused", () => {
    expect(pinOf(block("CERTIFICATE", `${A.slice(0, 100)}!${A.slice(100)}`))).toBeNull();
    expect(pinOf(block("CERTIFICATE", `${A}\nA`))).toBeNull();
  });

  // KEEP(H3) pre-check: files v0.2.5 refused stay refused, and no file pins a certificate other than its first.
  test("malformed PEM files are refused, never pinned to another certificate", () => {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
    const badKey = (key as string).replace(/\n[A-Za-z0-9+/]{10}/, "\n!!!!!!!!!!");
    const refused: [string, string][] = [
      ["a certificate block without END, then a second certificate", `-----BEGIN CERTIFICATE-----\n${A}\n${CERT_B}`],
      ["a key block with bad base64 before the certificate", badKey + CERT_A],
      ["a malformed BEGIN line before the certificate", `-----BEGIN FOO----x\n${CERT_A}`],
      ["an unknown block without END before the certificate", `-----BEGIN FOO-----\nAAAA\n${CERT_A}`],
      ["an indented BEGIN line", `  ${CERT_A}`],
      ["a byte order mark before BEGIN", `\ufeff${CERT_A}`],
    ];
    for (const [what, pem] of refused) expect([what, pinOf(pem)]).toEqual([what, null]);
    // Still read as v0.2.5 read them.
    expect(pinOf(`${CERT_A.replace("-----END CERTIFICATE-----", "-----END CERTIFICATE-----trailing")}`)).toBe(PIN_A);
    expect(pinOf(block("FOO", "!!!!not base64!!!!") + CERT_A)).toBe(PIN_A);
  });

  test("rare PEM shapes read as v0.2.5 read them", () => {
    const cases: [string, string | Buffer, string | null][] = [
      ["TRUSTED CERTIFICATE then CERTIFICATE", block("TRUSTED CERTIFICATE", lines(B_DER)) + CERT_A, PIN_A],
      ["bad base64 in an unknown-label block before the certificate", block("FOO", "!!!!not base64!!!!") + CERT_A, PIN_A],
      [
        "a 0xA0 byte inside the base64",
        Buffer.concat([
          Buffer.from(`-----BEGIN CERTIFICATE-----\n${A.slice(0, 100)}`),
          Buffer.from([0xa0]),
          Buffer.from(`${A.slice(100)}\n-----END CERTIFICATE-----\n`),
        ]),
        null,
      ],
      ["a final AA= group", block("CERTIFICATE", `${A}\nAA=`), null],
      ["a final AAAAA= group", block("CERTIFICATE", `${A}\nAAAAA=`), null],
      ["spaces after the BEGIN dashes", CERT_A.replace("CERTIFICATE-----\n", "CERTIFICATE-----   \n"), PIN_A],
      ["text after the BEGIN dashes", CERT_A.replace("BEGIN CERTIFICATE-----", "BEGIN CERTIFICATE-----x"), null],
      ["text after the END dashes", CERT_A.replace("END CERTIFICATE-----", "END CERTIFICATE-----trailing"), PIN_A],
      ["base64 on the BEGIN line", CERT_A.replace("CERTIFICATE-----\n", "CERTIFICATE-----"), null],
      ["END on the line of the base64", CERT_A.replace("\n-----END", "-----END"), null],
      ["an unknown block missing its END, no certificate", `-----BEGIN FOO-----\n${A}\n`, null],
    ];
    for (const [name, content, wanted] of cases) {
      expect([name, pinOf(content)]).toEqual([name, wanted]);
    }
  });
});
