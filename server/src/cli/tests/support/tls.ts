// A fresh self-signed certificate for a test server, as `rcgen::generate_simple_self_signed` made it:
// ECDSA P-256, the given DNS names as subject alternative names.

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { TempDir } from "./omzero.ts";

export interface SelfSigned {
  /// PEM of the certificate.
  cert: string;
  /// PEM of the PKCS#8 private key.
  key: string;
  /// The certificate's DER, whose SHA-256 is the pinned fingerprint.
  der: Uint8Array;
}

export function selfSigned(names: readonly string[]): SelfSigned {
  using dir = new TempDir();
  const keyPath = join(dir.path, "key.pem");
  const certPath = join(dir.path, "cert.pem");
  const san = names.map((name) => `DNS:${name}`).join(",");
  const made = Bun.spawnSync({
    cmd: [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "2",
      "-subj",
      "/CN=rcgen self signed cert",
      "-addext",
      `subjectAltName=${san}`,
    ],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (made.exitCode !== 0) {
    throw new Error(`openssl failed: ${made.stderr.toString()}`);
  }
  const cert = readFileSync(certPath, "utf8");
  const key = readFileSync(keyPath, "utf8");
  return { cert, key, der: new Uint8Array(new X509Certificate(cert).raw) };
}
