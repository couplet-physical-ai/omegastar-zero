// Checks the APNs signer and HTTP/2 request.

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";

import { jsonParam, settings } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { p8, verify } from "./apns-test-helpers.ts";
import {
  ApnsClient,
  configured,
  gateway,
  type Outcome,
  outcome,
  makeProviderToken,
  requireRingKeyParts,
  send,
  serdeJson,
  Signer,
  signer,
  type Stored,
  stored,
  view,
} from "./apns.ts";
import { seal } from "./crypto.ts";

describe("apns", () => {
  test("push_is_configured_only_with_team_key_id_and_key", () => {
    const full: Stored = {
      team_id: "TEAM123456",
      key_id: "KEY1234567",
      bundle_id: "",
      environment: "sandbox",
      key: "sealed",
    };
    expect(configured(full)).toBe(true);
    const missing: Stored[] = [
      { ...full, team_id: "" },
      { ...full, key_id: "" },
      { ...full, key: null },
    ];
    for (const partial of missing) {
      expect(configured(partial)).toBe(false);
      expect(view(partial).configured).toBe(false);
    }
  });

  test("provider_tokens_are_es256_jwts_apple_can_verify", async () => {
    const [pem, publicKey] = p8();
    const keySigner = await Signer.load("TEAM123456", "KEY1234567", pem);
    const token = await keySigner.signToken(1_765_000_000);
    const [header, claims] = verify(token, publicKey);
    // The bytes v0.2.5 signed: sorted keys, compact.
    expect(token.split(".").slice(0, 2).join(".")).toBe(
      "eyJhbGciOiJFUzI1NiIsImtpZCI6IktFWTEyMzQ1NjcifQ.eyJpYXQiOjE3NjUwMDAwMDAsImlzcyI6IlRFQU0xMjM0NTYifQ",
    );
    expect(header).toStrictEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(claims).toStrictEqual({ iss: "TEAM123456", iat: 1_765_000_000 });
  });

  test("only_p256_pkcs8_keys_are_accepted", async () => {
    const notAKey = `-----BEGIN PRIVATE KEY-----\n${Buffer.alloc(64, 7).toString("base64")}\n-----END PRIVATE KEY-----`;
    for (const pem of ["", "not base64 at all", notAKey]) {
      await expect(Signer.load("T", "K", pem)).rejects.toThrow("the key is not an Apple push .p8 key");
    }
  });

  test("provider_tokens_are_reused_for_fifty_minutes_per_key", async () => {
    const [pem] = p8();
    const first = await Signer.load("TEAMCACHE1", "KEYA", pem);
    const other = await Signer.load("TEAMCACHE1", "KEYB", pem);
    const [replaced, publicKey] = p8();
    const newKey = await Signer.load("TEAMCACHE1", "KEYA", replaced);
    const start = await makeProviderToken(first, 1_000);
    expect(await makeProviderToken(first, 1_000 + 2_999)).toBe(start);
    expect(await makeProviderToken(other, 1_000)).not.toBe(start);
    const afterReplace = await makeProviderToken(newKey, 1_000 + 1);
    expect(afterReplace).not.toBe(start);
    verify(afterReplace, publicKey);
    const renewed = await makeProviderToken(first, 1_000 + 3_000);
    expect(renewed).not.toBe(start);
    expect(await makeProviderToken(first, 1_000 + 3_001)).toBe(renewed);
    // Pushes at the same moment share one token, as the Rust mutex made them.
    const [a, b] = await Promise.all([makeProviderToken(first, 9_000), makeProviderToken(first, 9_000)]);
    expect(a).toBe(b);
  });

  test("devices_pick_apples_gateway_unless_overridden", () => {
    expect(gateway(null, "production")).toBe("https://api.push.apple.com");
    expect(gateway(null, "sandbox")).toBe("https://api.sandbox.push.apple.com");
    expect(gateway("http://127.0.0.1:8444/", "sandbox")).toBe("http://127.0.0.1:8444");
  });

  test("apples_answers_sort_into_sent_gone_and_failed", () => {
    const cases: [number, string, Outcome][] = [
      [200, "", { type: "sent" }],
      [410, '{"reason":"Unregistered"}', gone(410, "Unregistered")],
      [400, '{"reason":"BadDeviceToken"}', gone(400, "BadDeviceToken")],
      [400, '{"reason":"Unregistered"}', gone(400, "Unregistered")],
      [400, '{"reason":"BadTopic"}', failed(400, "BadTopic")],
      [403, '{"reason":"InvalidProviderToken"}', failed(403, "InvalidProviderToken")],
      [500, "oops", failed(500, "")],
    ];
    for (const [status, body, expected] of cases) {
      expect(outcome(status, body)).toStrictEqual(expected);
    }
  });

  // Beyond the Rust inline tests: the key formats ring takes, the JSON bytes and the request on the wire.

  test("keys_follow_rings_pkcs8_rules", async () => {
    const { secret, point } = p256();
    // ring's own layout, with the curve in `[0] parameters`, and the common one without it.
    expect(await accepted(pkcs8({ secret, point, parameters: true }))).toBe(true);
    expect(await accepted(pkcs8({ secret, point }))).toBe(true);
    // ring required the public point (RFC 5915 makes it optional).
    await expectRefused(pkcs8({ secret }));
    await expectRefused(pkcs8({ secret, parameters: true }));
    // The public point must be the one of the private key: not off the curve, not another key's.
    const wrong = Buffer.from(point);
    wrong[64] = (wrong[64] as number) ^ 1;
    await expectRefused(pkcs8({ secret, point: wrong }));
    await expectRefused(pkcs8({ secret, point: p256().point, parameters: true }));
    await expectRefused(pkcs8({ secret, point: p256().point }));
    // The scalar is exactly 32 bytes: one with its leading zero byte dropped, or a zero byte added, is refused.
    let zero = p256();
    while (zero.secret[0] !== 0) zero = p256();
    await expectRefused(pkcs8({ secret: zero.secret.subarray(1), point: zero.point, parameters: true }));
    await expectRefused(pkcs8({ secret: zero.secret.subarray(1), point: zero.point }));
    await expectRefused(pkcs8({ secret: Buffer.concat([Buffer.from([0]), secret]), point, parameters: true }));
    expect(await accepted(pkcs8({ secret: zero.secret, point: zero.point, parameters: true }))).toBe(true);
    // Each of ring's rules on its own, as the import alone takes a key without its point.
    expect(() => requireRingKeyParts(pkcs8({ secret, point, parameters: true }))).not.toThrow();
    expect(() => requireRingKeyParts(pkcs8({ secret }))).toThrow("the public point is missing");
    expect(() => requireRingKeyParts(pkcs8({ secret, point: p256().point }))).toThrow("does not match the private key");
    expect(() => requireRingKeyParts(pkcs8({ secret: secret.subarray(1), point }))).toThrow("is not 32 bytes");
    expect(() => requireRingKeyParts(pkcs8({ secret: Buffer.concat([Buffer.from([0]), secret]), point }))).toThrow(
      "is not 32 bytes",
    );
    // A scalar of 0 or of the group order is refused.
    expect(await accepted(pkcs8({ secret: Buffer.alloc(32), point }))).toBe(false);
    const order = Buffer.from("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", "hex");
    expect(await accepted(pkcs8({ secret: order, point }))).toBe(false);
    // PKCS#8 v2, other curves and trailing bytes are refused.
    expect(await accepted(pkcs8({ secret, point, version: 1 }))).toBe(false);
    expect(await accepted(Buffer.concat([pkcs8({ secret, point }), Buffer.from([0])]))).toBe(false);
    expect(await accepted(pkcs8({ secret, point, algorithm: P384_ALGORITHM }))).toBe(false);
    // CRLF line ends and surrounding blanks are fine, as `str::lines` and `str::trim` read them.
    const good = pemOf(pkcs8({ secret, point }));
    expect(await loads(`\r\n  ${good.replaceAll("\n", "\r\n")}`)).toBe(true);
    // A space inside a line or a symbol outside the alphabet is refused, as the `base64` crate refused it.
    const body = pkcs8({ secret, point }).toString("base64");
    expect(await loads(`${body.slice(0, 10)} ${body.slice(10)}`)).toBe(false);
    expect(await loads(`${body.slice(0, 10)}*${body.slice(10)}`)).toBe(false);
  });

  test("every_key_shape_v025_took_still_loads", async () => {
    const { key, secret, point } = p256();
    const apple = pkcs8({ secret, point, parameters: true });
    const body = apple.toString("base64");
    const lines = (width: number) => body.match(new RegExp(`.{1,${width}}`, "g")) ?? [];
    const pem = (label = "PRIVATE KEY", eol = "\n", width = 64) =>
      `-----BEGIN ${label}-----${eol}${lines(width).join(eol)}${eol}-----END ${label}-----${eol}`;
    let zero = p256();
    while (zero.secret[0] !== 0) zero = p256();
    const shapes: [string, string][] = [
      ["Apple .p8 layout, 64 columns", pem()],
      ["node/OpenSSL PKCS#8 export", key.export({ format: "pem", type: "pkcs8" }) as string],
      ["empty attributes [0]", pemOf(pkcs8({ secret, point, parameters: true, attributes: true }))],
      ["32-byte scalar with a leading zero", pemOf(pkcs8({ secret: zero.secret, point: zero.point, parameters: true }))],
      ["CRLF line ends", pem("PRIVATE KEY", "\r\n")],
      ["body on one line", pem("PRIVATE KEY", "\n", body.length)],
      ["76-column lines", pem("PRIVATE KEY", "\n", 76)],
      ["body only", `${lines(64).join("\n")}\n`],
      ["leading blank lines and spaces", `\n\n   ${pem()}`],
      ["every line indented", pem().split("\n").map((l) => (l ? `    ${l}` : l)).join("\n")],
      ["trailing spaces and tabs", pem().split("\n").map((l) => (l ? `${l} \t` : l)).join("\n")],
      ["label EC PRIVATE KEY around PKCS#8", pem("EC PRIVATE KEY")],
      ["no END line", pem().replace(/-----END[^\n]*\n/, "")],
      ["no-break spaces at line ends", pem().split("\n").map((l) => (l ? `${l}\u00a0` : l)).join("\n")],
    ];
    for (const [name, text] of shapes) {
      expect([name, await loads(text)]).toStrictEqual([name, true]);
    }
    const refused: [string, string][] = [
      ["text before BEGIN", `Here is the key\n${pem()}`],
      ["text after END", `${pem()}\nthanks\n`],
      ["space inside a body line", pem().replace(/(\n.{10})/, "$1 ")],
      ["not base64 at all", "not base64 at all"],
      ["SEC1 EC PRIVATE KEY", key.export({ format: "pem", type: "sec1" }) as string],
      ["ECPrivateKey version 2", pemOf(pkcs8({ secret, point, parameters: true, ecVersion: 2 }))],
      ["secp256k1", SECP256K1],
      ["P-384", generated("ec", { namedCurve: "P-384" })],
      ["Ed25519", generated("ed25519", {})],
      ["RSA", generated("rsa", { modulusLength: 2048 })],
    ];
    for (const [name, text] of refused) {
      expect([name, await loads(text)]).toStrictEqual([name, false]);
    }
    // Documented difference: JavaScript's trim keeps U+0085 at a line end (Rust's str::trim removed it), so it is refused.
    expect(await loads(pem().split("\n").map((l) => (l ? `${l}\u0085` : l)).join("\n"))).toBe(false);
    // Documented difference: JavaScript's trim removes U+FEFF at a line end (Rust's str::trim kept it), so it loads.
    expect(await loads(pem().split("\n").map((l) => (l ? `${l}\ufeff` : l)).join("\n"))).toBe(true);
  });

  test("the_stored_setup_reads_as_serde_reads_it_and_opens_its_key", async () => {
    const temp = await TempDb.create();
    if (temp === null) {
      return;
    }
    const state = testState([]);
    await state.attachDb(await temp.connect());
    try {
      const pool = state.db().sql;
      const empty = await stored(pool);
      expect(empty).toStrictEqual({ team_id: "", key_id: "", bundle_id: "", environment: "production", key: null });
      expect(await signer(pool, empty)).toBeNull();
      const [pem, publicKey] = p8();
      const setup = {
        team_id: "TEAM123456",
        key_id: "KEY1234567",
        bundle_id: "org.example.app",
        environment: "sandbox",
        key: await seal(pool, new TextEncoder().encode(pem)),
        unknown: "ignored",
      };
      await settings.set(pool, "notify.apns", setup);
      const found = await stored(pool);
      expect(Object.keys(found)).toStrictEqual(["team_id", "key_id", "bundle_id", "environment", "key"]);
      expect(view(found)).toStrictEqual({
        team_id: "TEAM123456",
        key_id: "KEY1234567",
        bundle_id: "org.example.app",
        environment: "sandbox",
        configured: true,
      });
      const opened = await signer(pool, found);
      const [header, claims] = verify((await opened?.signToken(7)) ?? "", publicKey);
      expect([header, claims]).toStrictEqual([{ alg: "ES256", kid: "KEY1234567" }, { iss: "TEAM123456", iat: 7 }]);
      // A key absent from settings is not opened.
      expect(await signer(pool, { ...found, team_id: "" })).toBeNull();
      // `key` may be missing; a value serde cannot read is a 500.
      await settings.set(pool, "notify.apns", { team_id: "T", key_id: "K", bundle_id: "", environment: "production" });
      expect((await stored(pool)).key).toBeNull();
      await pool.unsafe("UPDATE omz.settings SET value = $1 WHERE key = 'notify.apns'", [
        jsonParam(pool, { team_id: "T", key_id: "K", bundle_id: "", environment: "staging" }),
      ]);
      await expect(stored(pool)).rejects.toThrow("JSON encoding failed");
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("json_is_written_as_serde_json_writes_a_value", () => {
    expect(serdeJson({ b: 1, a: [true, null, "x\n\u0001é"], "10": {}, "9": "" })).toBe(
      '{"10":{},"9":"","a":[true,null,"x\\n\\u0001é"],"b":1}',
    );
    expect(serdeJson({ iss: "TEAM", iat: 5 })).toBe('{"iat":5,"iss":"TEAM"}');
  });

  test("a_push_goes_out_over_http2_with_apples_headers", async () => {
    const seen: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer();
    server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
      let body = "";
      stream.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      stream.on("end", () => {
        seen.push({ headers, body });
        const dead = String(headers[":path"]).endsWith("/dead01");
        stream.respond({ ":status": dead ? 410 : 200 });
        stream.end(dead ? '{"reason":"Unregistered"}' : "");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const client = new ApnsClient();
    const [pem, publicKey] = p8();
    const bearer = await makeProviderToken(await Signer.load("TEAMPUSH01", "KEYPUSH001", pem), 1_765_000_000);
    const payload = { omz: { kind: "notify.test" }, aps: { badge: 1, alert: { title: "t", body: "b" } } };
    const push = (token: string, topic = "org.example.app") =>
      send(client, { base: `http://127.0.0.1:${port}`, token, topic, bearer, payload });
    try {
      expect(await push("00aa")).toStrictEqual({ type: "sent" });
      expect(await push("dead01")).toStrictEqual({ type: "gone", status: 410, reason: "Unregistered" });
      expect(await push("00bb", "org.exämple")).toStrictEqual({ type: "sent" });
      // A header value hyper refuses fails before it reaches the gateway.
      expect(await push("00cc", "a\nb")).toMatchObject({ type: "failed", status: null });
      expect(seen).toHaveLength(3);
    } finally {
      client.close();
      server.close();
    }
    const first = seen[0];
    expect(first?.headers[":method"]).toBe("POST");
    expect(first?.headers[":path"]).toBe("/3/device/00aa");
    expect(first?.headers["apns-topic"]).toBe("org.example.app");
    expect(first?.headers["apns-push-type"]).toBe("alert");
    expect(first?.headers["apns-priority"]).toBe("10");
    expect(first?.headers["content-type"]).toBe("application/json");
    expect(first?.headers.accept).toBe("*/*");
    const authorization = String(first?.headers.authorization);
    expect(authorization.startsWith("Bearer ")).toBe(true);
    const [header, claims] = verify(authorization.slice("Bearer ".length), publicKey);
    expect(header).toStrictEqual({ alg: "ES256", kid: "KEYPUSH001" });
    expect(claims).toStrictEqual({ iss: "TEAMPUSH01", iat: 1_765_000_000 });
    expect(first?.body).toBe('{"aps":{"alert":{"body":"b","title":"t"},"badge":1},"omz":{"kind":"notify.test"}}');
    expect(first?.headers["content-length"]).toBe(String(Buffer.byteLength(first?.body ?? "")));
    // A header value goes out as its UTF-8 bytes, as hyper sends it.
    expect(Buffer.from(String(seen[2]?.headers["apns-topic"]), "latin1").toString("utf8")).toBe("org.exämple");
  });

  test("an_unreachable_gateway_fails_with_reqwests_text", async () => {
    const client = new ApnsClient();
    const answer = (await send(client, {
      base: "http://127.0.0.1:9",
      token: "00aa",
      topic: "t",
      bearer: "b",
      payload: {},
    })) as { type: string; status: number | null; reason: string };
    expect(answer.type).toBe("failed");
    expect(answer.status).toBeNull();
    expect(answer.reason).not.toBe("");
    // A request that cannot be built fails without a status, with the parser's or the header check's text.
    const failure = async (base: string, topic = "t") =>
      (await send(client, { base, token: "00", topic, bearer: "b", payload: {} })) as {
        type: string;
        status: number | null;
        reason: string;
      };
    for (const [base, topic] of [
      ["not a url", "t"],
      ["mock:8444", "t"],
      ["http://127.0.0.1:9", "a\nb"],
      ["ftp://127.0.0.1:9", "t"],
    ] as const) {
      const refused = await failure(base, topic);
      expect(refused.type).toBe("failed");
      expect(refused.status).toBeNull();
      expect(refused.reason).not.toBe("");
    }
    client.close();
  });
});

/** A DER element. */
function tlv(tag: number, content: Uint8Array): Buffer {
  const length =
    content.length < 0x80 ? Buffer.from([content.length]) : Buffer.from([0x81, content.length]);
  return Buffer.concat([Buffer.from([tag]), length, content]);
}

/** A secp256k1 PKCS#8 key made by the openssl CLI (the runtime cannot generate one). */
const SECP256K1 = `-----BEGIN PRIVATE KEY-----
MIGEAgEAMBAGByqGSM49AgEGBSuBBAAKBG0wawIBAQQgNtiQLa2VmbQIQadBq8j4
0uGuuu0cFwlwII5U1h61umahRANCAATSQB1/5vaSO5GniwWp3pekOjuHwd0JOk0N
C6T/EUYXErWoxy9ndJ4LilshIQ2o0vMwAijP+8Hcom9ACn3pe2Ru
-----END PRIVATE KEY-----
`;

const P256_ALGORITHM = Buffer.from("06072a8648ce3d020106082a8648ce3d030107", "hex");
const P384_ALGORITHM = Buffer.from("06072a8648ce3d020106052b81040022", "hex");

/** A PKCS#8 document around an RFC 5915 `ECPrivateKey`. */
function pkcs8(parts: {
  secret: Uint8Array;
  point?: Uint8Array;
  parameters?: boolean;
  version?: number;
  ecVersion?: number;
  attributes?: boolean;
  algorithm?: Buffer;
}): Buffer {
  const ecKey = tlv(
    0x30,
    Buffer.concat([
      tlv(0x02, Buffer.from([parts.ecVersion ?? 1])),
      tlv(0x04, parts.secret),
      parts.parameters === true ? tlv(0xa0, P256_ALGORITHM.subarray(9)) : Buffer.alloc(0),
      parts.point === undefined
        ? Buffer.alloc(0)
        : tlv(0xa1, tlv(0x03, Buffer.concat([Buffer.from([0]), parts.point]))),
    ]),
  );
  return tlv(
    0x30,
    Buffer.concat([
      tlv(0x02, Buffer.from([parts.version ?? 0])),
      tlv(0x30, parts.algorithm ?? P256_ALGORITHM),
      tlv(0x04, ecKey),
      parts.attributes === true ? Buffer.from([0xa0, 0x00]) : Buffer.alloc(0),
    ]),
  );
}

/** A fresh P-256 key, its private scalar and its uncompressed public point. */
function p256(): { key: KeyObject; secret: Buffer; point: Buffer } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x ?? "", "base64url"),
    Buffer.from(jwk.y ?? "", "base64url"),
  ]);
  return { key: privateKey, secret: Buffer.from(jwk.d ?? "", "base64url"), point };
}

/** A fresh PKCS#8 PEM key of another kind. */
function generated(kind: string, options: object): string {
  const make = generateKeyPairSync as unknown as (k: string, o: object) => { privateKey: KeyObject };
  return make(kind, options).privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}

function gone(status: number, reason: string): Outcome {
  return { type: "gone", status, reason };
}

function failed(status: number, reason: string): Outcome {
  return { type: "failed", status, reason };
}

function pemOf(der: Buffer): string {
  return `-----BEGIN PRIVATE KEY-----\n${der.toString("base64")}\n-----END PRIVATE KEY-----\n`;
}

/** Whether `Signer` takes the pasted key `text`. */
async function loads(text: string): Promise<boolean> {
  try {
    return (await Signer.load("T", "K", text)) instanceof Signer;
  } catch {
    return false;
  }
}

/** Whether `Signer` takes the PKCS#8 document `der`. */
function accepted(der: Buffer): Promise<boolean> {
  return loads(pemOf(der));
}

/** `Signer` refuses the PKCS#8 document `der` as v0.2.5 did: 400 `invalid_apns_key`. */
async function expectRefused(der: Buffer): Promise<void> {
  await expect(Signer.load("T", "K", pemOf(der))).rejects.toMatchObject({
    kind: "domain",
    code: "invalid_apns_key",
    domainStatus: 400,
    message: "the key is not an Apple push .p8 key",
  });
}
