// The tests also use a key, sealed key and token made by the Rust code (ring 0.17.14
// `Ed25519KeyPair::generate_pkcs8`, the same `Signer::sign` and `jwks`).

import { describe, expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify as edVerify } from "node:crypto";
import { createLocalJWKSet, jwtVerify } from "jose";

import { parsePgUrl, type PgSystem, SerdeError, uuidFromU128 } from "../../core/index.ts";
import { decodeBase64, decodeBase64UrlNoPad, open } from "./crypto.ts";
import {
  type Claims,
  claims,
  claimsJson,
  generatePkcs8,
  LIFETIME,
  readClaims,
  Signer,
  signerPlace,
  type Who,
} from "./token.ts";

function signer(): Signer {
  return Signer.fromPkcs8(generatePkcs8());
}

function who(): Who {
  return {
    id: uuidFromU128(5n),
    email: "ada@example.com",
    name: "Ada",
    kind: "api_key",
    key_id: uuidFromU128(9n),
  };
}

function b64url(text: string): Buffer {
  return Buffer.from(text, "base64url");
}

/** Verifies `token` against the JWKS the way a service does and returns its claims. */
function verify(jwks: { keys: { kid: string; x: string }[] }, token: string): Claims | null {
  const [head, body, signature] = token.split(".");
  if (head === undefined || body === undefined || signature === undefined) return null;
  let header: { kid?: string; alg?: string };
  try {
    header = JSON.parse(b64url(head).toString("utf8"));
  } catch {
    return null;
  }
  const key = jwks.keys.find((k) => k.kid === header.kid);
  if (key === undefined) return null;
  expect(header.alg).toBe("EdDSA");
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" });
  if (!edVerify(null, Buffer.from(`${head}.${body}`), publicKey, b64url(signature))) return null;
  try {
    // `serde_json::from_slice::<Claims>`.
    return readClaims(b64url(body));
  } catch {
    return null;
  }
}

/** The claims the Rust server signed into `RUST_TOKEN`. */
function rustClaims(): Claims {
  return {
    iss: "omegastar-zero",
    aud: "hello",
    sub: uuidFromU128(5n),
    email: "ada@example.com",
    name: 'Ada "Q" Lovelace \u00e9\u0001',
    permissions: ["hello:read"],
    actor_type: "api_key",
    key_id: uuidFromU128(9n),
    iat: 1800000000,
    exp: 1800000060,
    jti: "019b3a2e-0000-7000-8000-000000000001",
  };
}

/** `readClaims` of `text` written back, or its error text. */
/** Reads `text` as claims and writes them back; `undefined` when the reader refuses it with a `SerdeError`. */
function readBack(text: string): string | undefined {
  try {
    return claimsJson(readClaims(text));
  } catch (error) {
    if (error instanceof SerdeError) return undefined;
    throw error;
  }
}

describe("token", () => {
  test("tokens_verify_against_the_jwks_of_their_key_only", async () => {
    const key = signer();
    const made = claims("hello", who(), ["hello:read"]);
    const token = await key.signToken(made);
    expect(verify(key.jwks(), token)).toEqual(made);
    expect(verify(signer().jwks(), token)).toBeNull();
    const tampered = token.replace(".", ".e30");
    expect(verify(key.jwks(), tampered)).toBeNull();
    expect(key.jwks().keys[0].kid.length).toBe(16);
  });

  test("claims_name_the_module_and_expire_in_a_minute", () => {
    const made = claims("hello", who(), ["hello:read"]);
    expect(made.aud).toBe("hello");
    expect(made.iss).toBe("omegastar-zero");
    expect(Number(made.exp) - Number(made.iat)).toBe(LIFETIME);
    expect(made.actor_type).toBe("api_key");
    expect(made.key_id).toBe(uuidFromU128(9n));
    expect(made.sub).toBe(uuidFromU128(5n));
    expect(Math.abs(Math.floor(Date.now() / 1000) - Number(made.iat))).toBeLessThanOrEqual(1);
    expect(made.jti).not.toBe(claims("hello", who(), []).jti);
  });

  const RUST_PKCS8 = "3051020101300506032b657004220420248e3aea84d87efb24af3215f1c76c4652ca8720ea155d7ab522e702c299c23d812100d223f965f04173ff853430415d2e95728d925d612d047e6c49c615460bce7a31";
  const RUST_TOKEN =
    "eyJhbGciOiJFZERTQSIsImtpZCI6IjY1ZGVlOTQ2OWUyZjk2MmEiLCJ0eXAiOiJKV1QifQ.eyJpc3MiOiJvbWVnYXN0YXItemVybyIsImF1ZCI6ImhlbGxvIiwic3ViIjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDA1IiwiZW1haWwiOiJhZGFAZXhhbXBsZS5jb20iLCJuYW1lIjoiQWRhIFwiUVwiIExvdmVsYWNlIMOpXHUwMDAxIiwicGVybWlzc2lvbnMiOlsiaGVsbG86cmVhZCJdLCJhY3Rvcl90eXBlIjoiYXBpX2tleSIsImtleV9pZCI6IjAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwOSIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMDYwLCJqdGkiOiIwMTliM2EyZS0wMDAwLTcwMDAtODAwMC0wMDAwMDAwMDAwMDEifQ.r_7dHmmxbwEDsmmzIris4kQ1FTxexFjywu3Vf29qyyrGllws26ltwhtqahtcp64rKXiGaOJhrzp1hFSXLXv4Aw";
  const RUST_JWKS = {"keys":[{"alg":"EdDSA","crv":"Ed25519","kid":"65dee9469e2f962a","kty":"OKP","use":"sig","x":"0iP5ZfBBc_-FNDBBXS6Vco2SXWEtBH5sScYVRgvOejE"}]};

  test("a key made by the Rust server signs the same token and publishes the same JWKS", async () => {
    const key = Signer.fromPkcs8(Buffer.from(RUST_PKCS8, "hex"));
    expect(key.jwks()).toEqual(RUST_JWKS as never);
    expect(JSON.stringify(key.jwks())).toBe(JSON.stringify(RUST_JWKS));
    const fixed = rustClaims();
    expect(await key.signToken(fixed)).toBe(RUST_TOKEN);
    expect(verify(RUST_JWKS, RUST_TOKEN)).toEqual(fixed);
  });

  test("a signing key stored by the Rust server opens and loads", () => {
    // `services.actor_key` as the Rust server stored it, sealed under the server key [7; 32].
    const stored = {"kid":"x","sealed":"BQUFBQUFBQUFBQUF0qCFKdCtejXjXDgAgU+NlHPIMul3Bjx8AV+qUw3lzpCCS9VaWHrgaxYyvdDeL+FVFhNX5eHNvSYMdlqIBXDaiASKWHslXMa/s6au7XaLftTffzAV7VC7TMukQocwfuXU4zEx"};
    const sealed = decodeBase64(stored.sealed);
    expect(sealed).not.toBeNull();
    const serverKey = decodeBase64UrlNoPad("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc") as Uint8Array;
    const pkcs8 = open(serverKey, sealed as Uint8Array);
    expect(Buffer.from(pkcs8).toString("hex")).toBe(RUST_PKCS8);
    expect(Signer.fromPkcs8(pkcs8).kid).toBe(RUST_JWKS.keys[0]?.kid as string);
  });

  test("generated keys have ring's PKCS#8 v2 layout and bad documents are refused", () => {
    const pkcs8 = Buffer.from(generatePkcs8());
    expect(pkcs8.length).toBe(83);
    expect(pkcs8.subarray(0, 16).toString("hex")).toBe(RUST_PKCS8.slice(0, 32));
    expect(pkcs8.subarray(48, 51).toString("hex")).toBe("812100");
    const inconsistent = Buffer.from(pkcs8);
    inconsistent[60] = (inconsistent[60] ?? 0) ^ 1;
    expect(() => Signer.fromPkcs8(inconsistent)).toThrow();
    expect(() => Signer.fromPkcs8(pkcs8.subarray(0, 48))).toThrow();
  });

  test("the reader refuses what ring refused and accepts the legacy [1]-constructed form", async () => {
    const v2 = Buffer.from(RUST_PKCS8, "hex");
    const seed = v2.subarray(16, 48);
    const pub = v2.subarray(51);
    // ring's legacy v2 writers: the public key as `[1]` constructed around a BIT STRING.
    const legacy = Buffer.concat([Buffer.from("3053020101300506032b657004220420", "hex"), seed, Buffer.from("a123032100", "hex"), pub]);
    const fromLegacy = Signer.fromPkcs8(legacy);
    expect(fromLegacy.jwks()).toEqual(RUST_JWKS as never);
    expect(await fromLegacy.signToken(rustClaims())).toBe(RUST_TOKEN);
    // PKCS#8 v1, seed only (VersionNotSupported).
    const v1 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    expect(() => Signer.fromPkcs8(v1)).toThrow("the key that signs actor tokens could not be loaded");
    // Inconsistent public key (InconsistentComponents).
    const bad = Buffer.from(v2);
    bad[60] = (bad[60] ?? 0) ^ 1;
    expect(() => Signer.fromPkcs8(bad)).toThrow("the key that signs actor tokens could not be loaded");
    // Truncated (InvalidEncoding).
    expect(() => Signer.fromPkcs8(v2.subarray(0, 48))).toThrow("the key that signs actor tokens could not be loaded");
    expect(() => Signer.fromPkcs8(v2.subarray(0, 82))).toThrow("the key that signs actor tokens could not be loaded");
    expect(() => Signer.fromPkcs8(legacy.subarray(0, 84))).toThrow("the key that signs actor tokens could not be loaded");
    // Not Ed25519 (WrongAlgorithm): a P-256 PKCS#8 document.
    const p256 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" });
    expect(() => Signer.fromPkcs8(p256)).toThrow("the key that signs actor tokens could not be loaded");
    // node:crypto itself reads the v1 form, so refusing it is the reader's work.
    expect(createPrivateKey({ key: v1, format: "der", type: "pkcs8" }).asymmetricKeyType).toBe("ed25519");
  });

  test("a token signed here verifies with jose against the published JWKS", async () => {
    const key = signer();
    const made = claims("hello", who(), ["hello:read"]);
    const token = await key.signToken(made);
    const published = JSON.parse(JSON.stringify(key.jwks())) as { keys: Record<string, string>[] };
    const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(published), {
      issuer: "omegastar-zero",
      audience: "hello",
      algorithms: ["EdDSA"],
    });
    expect(protectedHeader).toEqual({ alg: "EdDSA", kid: key.kid, typ: "JWT" });
    expect(payload as unknown).toEqual(JSON.parse(claimsJson(made)));
    // The Rust key's token too, at iat + 30 s; another key's JWKS refuses it.
    const rust = Signer.fromPkcs8(Buffer.from(RUST_PKCS8, "hex"));
    const at = { currentDate: new Date(1_800_000_030_000) };
    const fromRust = await jwtVerify(await rust.signToken(rustClaims()), createLocalJWKSet(RUST_JWKS), at);
    expect(fromRust.payload.sub).toBe(uuidFromU128(5n));
    await expect(jwtVerify(RUST_TOKEN, createLocalJWKSet(published), at)).rejects.toThrow();
  });

  test("key_id is left out of the claims when there is none", async () => {
    const key = signer();
    const made = claims("hello", { ...who(), key_id: null }, []);
    const body = (await key.signToken(made)).split(".")[1] as string;
    const text = b64url(body).toString("utf8");
    expect(text.includes("key_id")).toBe(false);
    expect(Object.keys(JSON.parse(text))).toEqual([
      "iss", "aud", "sub", "email", "name", "permissions", "actor_type", "iat", "exp", "jti",
    ]);
  });

  test("claims read as serde reads them: i64 times, checked UUIDs, key_id optional", () => {
    const made = claims("hello", { ...who(), key_id: null }, []);
    const withIat = (iat: string): string | undefined => readBack(claimsJson(made).replace(/"iat":\d+/, `"iat":${iat}`));
    // Refused: a float (even an integral one or `-0`) and an integer past i64::MAX.
    expect(withIat("1.0")).toBeUndefined();
    expect(withIat("-0")).toBeUndefined();
    expect(withIat("9223372036854775808")).toBeUndefined();
    expect(withIat("9223372036854775807")).toContain('"iat":9223372036854775807,');
    expect(withIat("17")).toContain('"iat":17,');
    // Every `i64` stays exact through read and write, beyond 2^53 too, up to both bounds.
    for (const n of ["9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"]) {
      expect(withIat(n)).toContain(`"iat":${n},`);
      const both = claimsJson(made).replace(/"iat":\d+/, `"iat":${n}`).replace(/"exp":\d+/, `"exp":${n}`);
      const read = readClaims(both);
      expect(read.iat).toBe(BigInt(n));
      expect(read.exp).toBe(BigInt(n));
      expect(claimsJson(read)).toBe(both);
    }
    // Refused: below i64::MIN, and `exp` past i64::MAX.
    expect(withIat("-9223372036854775809")).toBeUndefined();
    expect(readBack(claimsJson(made).replace(/"exp":\d+/, '"exp":9223372036854775808'))).toBeUndefined();
    // Refused: a `sub` that is not a UUID.
    expect(readBack(claimsJson(made).replace(/"sub":"[^"]+"/, '"sub":"not-a-uuid"'))).toBeUndefined();
    // Any form `Uuid` reads is written back hyphenated, lowercase.
    const braced = claimsJson(made).replace(/"jti":"[^"]+"/, '"jti":"{A1A2A3A4-B1B2-C1C2-D1D2-D3D4D5D6D7D8}"');
    expect(readBack(braced)).toContain('"jti":"a1a2a3a4-b1b2-c1c2-d1d2-d3d4d5d6d7d8"');
    const keyed = claimsJson(made).replace('"iat"', '"key_id":"A1A2A3A4B1B2C1C2D1D2D3D4D5D6D7D8","iat"');
    expect(readBack(keyed)).toContain('"key_id":"a1a2a3a4-b1b2-c1c2-d1d2-d3d4d5d6d7d8"');
    expect(readBack(claimsJson(made).replace('"iat"', '"key_id":null,"iat"'))).toBe(claimsJson(made));
    // Refused: a missing `jti`.
    expect(readBack(claimsJson(made).replace(/,"jti":"[^"]+"/, ""))).toBeUndefined();
  });

  test("each database keeps its own signing key, by sqlx's host, port and database", () => {
    const bare: PgSystem = {
      username: () => "omz",
      homeDir: () => undefined,
      exists: () => false,
      readPgpass: () => undefined,
    };
    const place = (url: string): string => signerPlace(parsePgUrl(url, () => undefined, bare));
    expect(place("postgres://omz:pw@db.example.com:6432/omz?sslmode=disable")).toBe("db.example.com:6432/omz");
    expect(place("postgres://omz@[::1]/demo")).toBe("[::1]:5432/demo");
    expect(place("postgres://omz@db.example.com")).toBe("db.example.com:5432/");
    // A socket leaves the host at its default, as `get_host` did.
    expect(place("postgres://omz@%2Ftmp/omz")).toBe("localhost:5432/omz");
  });
});
