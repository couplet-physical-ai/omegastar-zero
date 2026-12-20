import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { type Caller, Claims, LIFETIME, Role, TokenError, signToken, validRoom, verifyToken } from "./token.ts";

const SECRET = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const NOW = 1_800_000_000;

/** `Uuid::from_u128(7).to_string()`. */
const ID_7 = "00000000-0000-0000-0000-000000000007";

function ada(): Caller {
  return {
    id: ID_7,
    name: "Ada Lovelace",
    email: "ada@example.com",
  };
}

function part(token: string, index: number): Record<string, unknown> {
  const text = token.split(".")[index] ?? "";
  return JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Record<string, unknown>;
}

function hmacSign(secret: Uint8Array, body: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

async function kind(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(TokenError);
    return (error as TokenError).kind;
  }
  return undefined;
}

function rsplitOnce(text: string, at: string): [string, string] {
  const index = text.lastIndexOf(at);
  return [text.slice(0, index), text.slice(index + 1)];
}

function splitOnce(text: string, at: string): [string, string] {
  const index = text.indexOf(at);
  return [text.slice(0, index), text.slice(index + 1)];
}

describe("tests", () => {
  test("a_token_names_the_caller_and_one_room_for_an_hour", async () => {
    const token = await signToken(Claims.new(ada(), "weekly-ops", Role.Moderator, NOW), SECRET);
    expect(token.split(".").length).toBe(3);
    expect(part(token, 0)).toEqual({ alg: "HS256", typ: "JWT" });
    const claims = part(token, 1) as {
      iss: string;
      aud: string;
      sub: string;
      room: string;
      iat: number;
      nbf: number;
      exp: number;
      context: {
        user: { id: string; name: string; email: string; moderator: boolean };
        features: { recording: boolean; livestreaming: boolean };
      };
    };
    expect(claims.iss).toBe("omz");
    expect(claims.aud).toBe("jitsi");
    expect(claims.sub).toBe("meet.jitsi");
    expect(claims.room).toBe("weekly-ops");
    expect(claims.iat).toBe(NOW);
    expect(claims.nbf).toBe(NOW - 10);
    expect(claims.exp).toBe(NOW + 3600);
    expect(claims.context.user.id).toBe(ID_7);
    expect(claims.context.user.name).toBe("Ada Lovelace");
    expect(claims.context.user.email).toBe("ada@example.com");
    expect(claims.context.user.moderator).toBe(true);
    expect(claims.context.features.recording).toBe(false);
    expect(claims.context.features.livestreaming).toBe(false);
    const back = await verifyToken(token, SECRET, NOW);
    expect(back).toEqual(Claims.new(ada(), "weekly-ops", Role.Moderator, NOW));
    const guest = Claims.new(ada(), "weekly-ops", Role.Member, NOW);
    expect(guest.context.user.moderator).toBe(false);
  });

  test("the_signature_is_hmac_sha256_over_header_and_payload", async () => {
    const token = await signToken(Claims.new(ada(), "r", Role.Member, NOW), SECRET);
    const [body, signature] = rsplitOnce(token, ".");
    expect(signature).toBe(hmacSign(SECRET, body));
  });

  test("forged_expired_early_and_broken_tokens_are_refused", async () => {
    const token = await signToken(Claims.new(ada(), "r", Role.Moderator, NOW), SECRET);
    expect(await kind(() => verifyToken(token, new TextEncoder().encode("another secret"), NOW))).toBe(
      "Signature",
    );
    expect(await kind(() => verifyToken(token, SECRET, NOW + LIFETIME - 1))).toBeUndefined();
    expect(await kind(() => verifyToken(token, SECRET, NOW + LIFETIME))).toBe("Expired");
    expect(await kind(() => verifyToken(token, SECRET, NOW - 10))).toBeUndefined();
    expect(await kind(() => verifyToken(token, SECRET, NOW - 11))).toBe("Expired");
    const [body] = rsplitOnce(token, ".");
    const [header] = splitOnce(body, ".");
    const other = await signToken(Claims.new(ada(), "other", Role.Moderator, NOW), SECRET);
    const swapped = `${header}.${other.split(".")[1]}.${rsplitOnce(token, ".")[1]}`;
    expect(await kind(() => verifyToken(swapped, SECRET, NOW))).toBe("Signature");
    expect(await kind(() => verifyToken("nodots", SECRET, NOW))).toBe("Malformed");
    expect(await kind(() => verifyToken("a.b", SECRET, NOW))).toBe("Malformed");
    expect(await kind(() => verifyToken("a.b.!!", SECRET, NOW))).toBe("Encoding");
    const junk = `${header}.!!`;
    const signedJunk = hmacSign(SECRET, junk);
    expect(await kind(() => verifyToken(`${junk}.${signedJunk}`, SECRET, NOW))).toBe("Encoding");
    // URL_SAFE_NO_PAD: a `+`/`/` symbol or an impossible length is refused.
    const [signedBody, signature] = rsplitOnce(token, ".");
    // Documented difference: jose decodes a `=`-padded signature, so the HMAC matches (v0.2.5: Encoding).
    expect(await kind(() => verifyToken(`${signedBody}.${signature}=`, SECRET, NOW))).toBeUndefined();
    expect(await kind(() => verifyToken(`${signedBody}.${signature.replaceAll("-", "+").replaceAll("_", "/")}x`, SECRET, NOW))).toBe(
      "Encoding",
    );
    expect(await kind(() => verifyToken(`${signedBody}.${signature}AA`, SECRET, NOW))).toBe("Encoding");
    // 32 bytes end in a symbol whose low 4 bits are padding.
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const stray = ALPHABET[ALPHABET.indexOf(signature.slice(-1)) | 1];
    expect(await kind(() => verifyToken(`${signedBody}.${signature.slice(0, -1)}${stray}`, SECRET, NOW))).toBe("Encoding");
    expect(await kind(() => verifyToken(`${signedBody}.${signature.slice(0, -1)}${stray}=`, SECRET, NOW))).toBe("Encoding");
    // The signature was decoded before the HMAC: set trailing bits on a wrong signature are still `Encoding`.
    expect(await kind(() => verifyToken(`${swapped.slice(0, swapped.lastIndexOf("."))}.${signature.slice(0, -1)}${stray}`, SECRET, NOW))).toBe(
      "Encoding",
    );
    // The payload was decoded after the HMAC: set trailing bits there are `Encoding`, even on an expired token.
    const json = ["", " ", "  "].map((space) => `${JSON.stringify(Claims.new(ada(), "r", Role.Member, NOW))}${space}`).find((text) => text.length % 3 === 2) ?? "";
    const payload = b64(json);
    const strayPayload = `${payload.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(payload.slice(-1)) | 1]}`;
    const strayBody = `${header}.${strayPayload}`;
    expect(await kind(() => verifyToken(`${header}.${payload}.${hmacSign(SECRET, `${header}.${payload}`)}`, SECRET, NOW))).toBeUndefined();
    expect(await kind(() => verifyToken(`${strayBody}.${hmacSign(SECRET, strayBody)}`, SECRET, NOW))).toBe("Encoding");
    expect(await kind(() => verifyToken(`${strayBody}.${hmacSign(SECRET, strayBody)}`, SECRET, NOW + LIFETIME))).toBe("Encoding");
    expect(await kind(() => verifyToken(`${strayBody}.${signature}`, SECRET, NOW))).toBe("Signature");
    const text = `${header}.${b64("[]")}`;
    const signedText = hmacSign(SECRET, text);
    expect(await kind(() => verifyToken(`${text}.${signedText}`, SECRET, NOW))).toBe("Json");
  });

  test("the_token_is_the_v025_token_byte_for_byte", async () => {
    // Made by v0.2.5's `token::sign` (ring + serde_json) for these claims and SECRET.
    const rust =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJvbXoiLCJhdWQiOiJqaXRzaSIsInN1YiI6Im1lZXQuaml0c2kiLCJyb29tIjoid2Vla2x5LW9wcyIsImlhdCI6MTgwMDAwMDAwMCwibmJmIjoxNzk5OTk5OTkwLCJleHAiOjE4MDAwMDM2MDAsImNvbnRleHQiOnsidXNlciI6eyJpZCI6IjAwMDAwMDAwLTAwMDAtMDAwMC0wMDAwLTAwMDAwMDAwMDAwNyIsIm5hbWUiOiJBZGEgTG92ZWxhY2UiLCJlbWFpbCI6ImFkYUBleGFtcGxlLmNvbSIsIm1vZGVyYXRvciI6dHJ1ZX0sImZlYXR1cmVzIjp7InJlY29yZGluZyI6ZmFsc2UsImxpdmVzdHJlYW1pbmciOmZhbHNlfX19.Gx29d9Rqq2AlYkdk7z-aqk_6aTXoiuu8REKvEGxfG7Q";
    expect(await signToken(Claims.new(ada(), "weekly-ops", Role.Moderator, NOW), SECRET)).toBe(rust);
    // The same bytes when the secret is given as text, as the secrets file holds it.
    expect(await signToken(Claims.new(ada(), "weekly-ops", Role.Moderator, NOW), "0123456789abcdef0123456789abcdef")).toBe(rust);
  });

  test("claims_must_be_present_and_typed", async () => {
    const header = b64('{"alg":"HS256","typ":"JWT"}');
    const signed = (claims: string) => `${header}.${b64(claims)}.${hmacSign(SECRET, `${header}.${b64(claims)}`)}`;
    const good = JSON.stringify(Claims.new(ada(), "r", Role.Member, NOW));
    expect(await kind(() => verifyToken(signed(good), SECRET, NOW))).toBeUndefined();
    expect(await kind(() => verifyToken(signed(good.replace(/"nbf":\d+,/, "")), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace(/,"exp":\d+/, "")), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace(`"exp":${NOW + 3600}`, `"exp":"${NOW + 3600}"`)), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace(`"exp":${NOW + 3600}`, `"exp":${NOW + 3600}.5`)), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace('"iss":"omz"', '"iss":7')), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace('"moderator":false', '"moderator":"no"')), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace(/,"context":.*}$/, "}")), SECRET, NOW))).toBe("Json");
    expect(await kind(() => verifyToken(signed(good.replace(/}$/, ',"extra":1}')), SECRET, NOW))).toBeUndefined();
    expect(await kind(() => verifyToken(signed("not json"), SECRET, NOW))).toBe("Json");
    // serde read the claims before the times: an expired token with broken claims is a `Json` error.
    expect(await kind(() => verifyToken(signed(good.replace('"iss":"omz"', '"iss":7')), SECRET, NOW + LIFETIME))).toBe("Json");
    // Documented difference: JSON.parse rounds an `exp` past 2^53, which the i64 schema then refuses (serde read it exactly).
    expect(await kind(() => verifyToken(signed(good.replace(`"exp":${NOW + 3600}`, '"exp":9007199254740993')), SECRET, NOW))).toBe("Json");
  });

  test("jose_reads_the_header_and_the_key", async () => {
    const claims = JSON.stringify(Claims.new(ada(), "r", Role.Member, NOW));
    const signed = (header: string, key = SECRET) => {
      const body = `${header}.${b64(claims)}`;
      return `${body}.${hmacSign(key, body)}`;
    };
    // v0.2.5 never read the header; only the HMAC over it counted.
    expect(await kind(() => verifyToken(signed(b64('{"alg":"HS256"}')), SECRET, NOW))).toBeUndefined();
    // Documented difference: header `alg: none` with a valid HMAC is refused (v0.2.5 accepted it).
    expect(await kind(() => verifyToken(signed(b64('{"alg":"none"}')), SECRET, NOW))).toBe("Malformed");
    // Documented difference: header `alg: HS512` over an HS256 HMAC is refused (v0.2.5 accepted it).
    expect(await kind(() => verifyToken(signed(b64('{"alg":"HS512","typ":"JWT"}')), SECRET, NOW))).toBe("Malformed");
    // Documented difference: a `crit` header is refused (v0.2.5 accepted it).
    expect(await kind(() => verifyToken(signed(b64('{"alg":"HS256","crit":["exp"],"exp":1}')), SECRET, NOW))).toBe("Malformed");
    // Documented difference: a header that is not base64url, not JSON or not an object is refused (v0.2.5 accepted it).
    expect(await kind(() => verifyToken(signed("!!"), SECRET, NOW))).toBe("Encoding");
    expect(await kind(() => verifyToken(signed(b64("hello")), SECRET, NOW))).toBe("Encoding");
    expect(await kind(() => verifyToken(signed(b64("[1]")), SECRET, NOW))).toBe("Encoding");
    const empty = new Uint8Array(0);
    // Documented difference: jose refuses a zero-length HMAC key for signing and verifying (v0.2.5 used it).
    expect(await kind(() => signToken(Claims.new(ada(), "r", Role.Member, NOW), empty))).toBe("Signature");
    expect(await kind(() => verifyToken(signed(b64('{"alg":"HS256","typ":"JWT"}'), empty), empty, NOW))).toBe("Signature");
  });

  test("room_names_are_lowercase_slugs_or_zulip_numbers", () => {
    for (const good of ["weekly-ops", "123456789012345", "a", "x_y", "a".repeat(64)]) {
      expect(validRoom(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "-lead",
      "_lead",
      "Upper",
      "has space",
      "dot.ted",
      "slash/x",
      "ünï",
      "a".repeat(65),
    ]) {
      expect(validRoom(bad), bad).toBe(false);
    }
  });
});
