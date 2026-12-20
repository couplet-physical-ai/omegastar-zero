// Port of the `pub(crate) mod tests` helpers of crates/omz-notify/src/apns.rs that tests.rs uses:
// a fresh `.p8` key and a check of ES256 provider tokens against its public key.

import { createPublicKey, generateKeyPairSync, verify as verifySignature } from "node:crypto";

/** A fresh `.p8`-style PEM key (PKCS#8, 64-character lines) and its uncompressed public point. */
export function p8(): [string, Uint8Array] {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const der = privateKey.export({ format: "der", type: "pkcs8" });
  const jwk = privateKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x ?? "", "base64url");
  const y = Buffer.from(jwk.y ?? "", "base64url");
  const body = der.toString("base64");
  const lines: string[] = [];
  for (let at = 0; at < body.length; at += 64) {
    lines.push(body.slice(at, at + 64));
  }
  const pem = `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
  return [pem, new Uint8Array(Buffer.concat([Buffer.from([0x04]), x, y]))];
}

/** Checks an ES256 provider token against `publicKey` and returns its header and claims; throws otherwise. */
export function verify(token: string, publicKey: Uint8Array): [unknown, unknown] {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error(`not a JWT: ${token}`);
  }
  const [header, claims, signature] = parts as [string, string, string];
  const key = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(publicKey.subarray(1, 33)).toString("base64url"),
      y: Buffer.from(publicKey.subarray(33, 65)).toString("base64url"),
    },
    format: "jwk",
  });
  const valid = verifySignature(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!valid) {
    throw new Error(`the signature of ${token} does not verify`);
  }
  return [decode(header), decode(claims)];
}

function decode(part: string): unknown {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}
