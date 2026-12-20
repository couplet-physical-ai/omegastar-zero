import { expect, test } from "bun:test";

import { newId, OmzError } from "../../core/index.ts";
import {
  type Credential,
  claims,
  credential,
  hash,
  invitePassword,
  pkceChallenge,
  randomToken,
  sameSecret,
  sessionCookie,
} from "./token.ts";

test("invite_passwords_follow_the_token_and_compare_in_full", () => {
  const one = invitePassword("token-a");
  expect(one).toBe(invitePassword("token-a"));
  expect(one).not.toBe(invitePassword("token-b"));
  expect(one.length).toBe(43);
  expect(sameSecret(one, invitePassword("token-a"))).toBe(true);
  expect(sameSecret(one, invitePassword("token-b"))).toBe(false);
  expect(sameSecret("abc", "abcd")).toBe(false);
  expect(sameSecret("abc", "abd")).toBe(false);
  expect(sameSecret("", "")).toBe(true);
});

function headers(pairs: [string, string][]): Headers {
  const out = new Headers();
  for (const [name, value] of pairs) out.append(name, value);
  return out;
}

function session(token: string, source: "Header" | "Cookie"): Credential {
  return { kind: "Session", token, source };
}

test("credentials_are_read_from_authorization_then_cookie", () => {
  const cases: [[string, string][], Credential][] = [
    [[], { kind: "None" }],
    [[["authorization", "Setup abc"]], { kind: "Setup" }],
    [[["authorization", "Bearer omz_s_abc"]], session("omz_s_abc", "Header")],
    [[["authorization", "Bearer omz_k_abc"]], { kind: "ApiKey", token: "omz_k_abc" }],
    [[["authorization", "Bearer eyJhbGciOi"]], { kind: "None" }],
    [[["authorization", "Basic eA=="]], { kind: "None" }],
    [[["cookie", "a=1; omz_session=omz_s_c; b=2"]], session("omz_s_c", "Cookie")],
    [
      [
        ["cookie", "a=1"],
        ["cookie", "omz_session=omz_s_d"],
      ],
      session("omz_s_d", "Cookie"),
    ],
    [[["cookie", "omz_session=; other=x"]], { kind: "None" }],
    [[["cookie", "xomz_session=omz_s_e"]], { kind: "None" }],
    [
      [
        ["authorization", "Bearer eyJ"],
        ["cookie", "omz_session=omz_s_f"],
      ],
      session("omz_s_f", "Cookie"),
    ],
    [
      [
        ["authorization", "Bearer omz_k_g"],
        ["cookie", "omz_session=omz_s_h"],
      ],
      { kind: "ApiKey", token: "omz_k_g" },
    ],
  ];
  for (const [pairs, expected] of cases) {
    expect({ pairs, got: credential(headers(pairs)) }).toEqual({ pairs, got: expected });
  }
  const both = headers([["cookie", "omz_session=omz_s_x"]]);
  both.set("authorization", "Setup t");
  expect(credential(both)).toEqual({ kind: "Setup" });
  expect(both.has("cookie")).toBe(true);
});

test("tokens_are_prefixed_random_and_hashed", () => {
  const a = randomToken("omz_s_");
  const b = randomToken("omz_s_");
  expect(a.startsWith("omz_s_")).toBe(true);
  expect(a.length).toBe("omz_s_".length + 43);
  expect(a).not.toBe(b);
  expect(hash(a).length).toBe(32);
  expect(hash(a)).toEqual(hash(`${a}`));
  expect(hash(a)).not.toEqual(hash(b));
  expect(hash("abc").toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("pkce_matches_the_rfc_example", () => {
  expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
});

test("session_cookie_is_http_only_secure_and_lax", () => {
  expect(sessionCookie("omz_s_abc")).toBe(
    "omz_session=omz_s_abc; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax",
  );
  expect(sessionCookie("bad\nvalue")).toBe("omz_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
});

function claimsError(jwt: string): OmzError {
  try {
    claims(jwt);
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error(`claims(${JSON.stringify(jwt)}) did not fail`);
}

test("claims_come_from_the_token_payload", () => {
  const id = newId();
  const payload = Buffer.from(`{"sub":"${id}","email":"a@example.com"}`).toString("base64url");
  expect(claims(`h.${payload}.s`).sub).toBe(id);
  expect(claims(`h.${payload}==.s`).sub).toBe(id);
  for (const bad of ["nodots", "h.!!.s", "h.e30.s"]) {
    const error = claimsError(bad);
    expect({ bad, kind: error.kind, code: error.code }).toEqual({ bad, kind: "domain", code: "keycloak_error" });
    expect(error.status()).toBe(502);
  }
});

// This case has no Rust test counterpart.
// Tokens rejected by Rust's parser return 502 `keycloak_error` here.
// jose and core serde supply the wording.
test("claims_refuses_what_rust_refused", () => {
  for (const jwt of ["nodots", "h.!!.s", "h.e30.s", "h.bnVsbA.s", "h.W10.s"]) {
    const error = claimsError(jwt);
    expect({ jwt, code: error.code, status: error.status() }).toEqual({ jwt, code: "keycloak_error", status: 502 });
  }
});

const NEST = `${"[".repeat(200)}${"]".repeat(200)}`;
const hex = (text: string) => Buffer.from(text, "hex");

const SUB = "123e4567-e89b-12d3-a456-426614174000";
const REFUSED = "refused";

// This case has no Rust test counterpart.
// It checks malformed payloads with `serde_json::from_slice::<Claims>` (serde_json 1.0.157, uuid 1.29.3).
// Each row records the payload and the decoded `sub`, or `REFUSED` (502 `keycloak_error`).
// The exact refusal wording is not asserted.
const CLAIMS_TABLE: [string | Buffer, string][] = [
  ["{}", REFUSED],
  ["{\"sub\":1}", REFUSED],
  ["{\"sub\":null}", REFUSED],
  ["{\"sub\":true}", REFUSED],
  ["{\"sub\":false}", REFUSED],
  ["{\"sub\":\"x\"}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\",\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"} x", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"},", REFUSED],
  ["[]", REFUSED],
  ["[\"123e4567-e89b-12d3-a456-426614174000\"]", SUB],
  ["[\"123e4567-e89b-12d3-a456-426614174000\",1]", REFUSED],
  ["[\"123e4567-e89b-12d3-a456-426614174000\",]", REFUSED],
  ["\"str\\n\\u0007\\u200b\"", REFUSED],
  ["1", REFUSED],
  ["-1", REFUSED],
  ["1.5", REFUSED],
  ["null", REFUSED],
  ["", REFUSED],
  ["   ", REFUSED],
  ["{\"sub\":\"\\u00zz\"}", REFUSED],
  ["{\"sub\":\"\\q\"}", REFUSED],
  ["{\"sub\":\"\\ud800\"}", REFUSED],
  ["{\"sub\":\"\\udc00\"}", REFUSED],
  ["{\"sub\":\"\\ud800\\u0041\"}", REFUSED],
  ["{\"x\":\"\\ud800\",\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", SUB],
  ["{\"x\":1e999,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", SUB],
  ["{\"sub\":1e999}", REFUSED],
  ["{\"sub\":18446744073709551616}", REFUSED],
  ["{\"sub\":-9223372036854775809}", REFUSED],
  ["{\"sub\":-0}", REFUSED],
  ["{\"sub\":0.1e-400}", REFUSED],
  ["{\"sub\":\"123E4567-E89B-12D3-A456-426614174000\"}", SUB],
  ["{\"sub\":\"123e4567e89b12d3a456426614174000\"}", SUB],
  ["{\"sub\":\"{123e4567-e89b-12d3-a456-426614174000}\"}", SUB],
  ["{\"sub\":\"URN:uuid:123e4567-e89b-12d3-a456-426614174000\"}", SUB],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\" ", REFUSED],
  ["{\"sub\"", REFUSED],
  ["{\"sub\" 1}", REFUSED],
  ["{sub:1}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\",}", REFUSED],
  [hex("efbbbf7b22737562223a2231323365343536372d653839622d313264332d613435362d343236363134313734303030227d"), REFUSED],
  [hex("7b22737562223a22ff227d"), REFUSED],
  [hex("7b2278223a22fffe222c22737562223a2231323365343536372d653839622d313264332d613435362d343236363134313734303030227d"), SUB],
  ["{\"sub\":\"a\tb\"}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\",\"extra\":{\"a\":[1,2,{\"b\":null}]}}", SUB],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\",\"x\":[1,2}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-42661417400\"}", REFUSED],
  ["{\"sub\":\"123e4567e89b12d3a45642661417400g\"}", REFUSED],
  ["{\"sub\":\"{123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"sub\":\"urn:uuid:123e4567-e89b-12d3-a456-42661417400Z\"}", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-4266141740é\"}", REFUSED],
  ["{\"sub\":\"1-2-3\"}", REFUSED],
  ["{\"sub\":\"\"}", REFUSED],
  ["{\n\"sub\":\n 5}", REFUSED],
  ["{\"x\":tru,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"x\":01,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"x\":-,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"x\":1.,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"x\":" + NEST + ",\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", SUB],
  ["[1]", REFUSED],
  ["{\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}\n  ", SUB],
  ["{\"sub\":\"\\u0041\"}", REFUSED],
  ["{\"sub\":[]}", REFUSED],
  ["{\"sub\":{}}", REFUSED],
  ["{\"\\ud800\":1,\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", REFUSED],
  ["{\"x\":\"\\ud800\\udc00\",\"sub\":\"123e4567-e89b-12d3-a456-426614174000\"}", SUB],
];

/// The Rust oracle (`serde_json` 1.0.157, `uuid` 1.29.3) read or refused each payload.
/// jose's `decodeJwt` with core serde matches those results, except for the cases below.
/// Keycloak never writes these unusual payloads; record the differences in release notes.
/// `JSON.parse` accepts duplicate `sub` keys, a BOM, and a lone surrogate in a key.
/// jose rejects a top-level array and invalid UTF-8 in another string because it expects a UTF-8 JSON object.
/// Byte payloads use their hexadecimal encoding as keys.
const JOSE_DIFFERS = new Map<string, string>([
  [`{"sub":"${SUB}","sub":"${SUB}"}`, SUB],
  [`["${SUB}"]`, REFUSED],
  ["efbbbf7b22737562223a2231323365343536372d653839622d313264332d613435362d343236363134313734303030227d", SUB],
  ["7b2278223a22fffe222c22737562223a2231323365343536372d653839622d313264332d613435362d343236363134313734303030227d", REFUSED],
  [`{"\\ud800":1,"sub":"${SUB}"}`, SUB],
]);

test("claims_read_payloads_as_serde_json", () => {
  for (const [payload, expected] of CLAIMS_TABLE) {
    const jwt = `h.${Buffer.from(payload).toString("base64url")}.s`;
    let got: string;
    try {
      got = claims(jwt).sub;
    } catch (error) {
      if (!(error instanceof OmzError)) throw error;
      expect({ payload: String(payload), code: error.code, status: error.status() }).toEqual({
        payload: String(payload),
        code: "keycloak_error",
        status: 502,
      });
      got = REFUSED;
    }
    const key = typeof payload === "string" ? payload : payload.toString("hex");
    const want = JOSE_DIFFERS.get(key) ?? expected;
    expect({ payload: String(payload), got }).toEqual({ payload: String(payload), got: want });
  }
});
