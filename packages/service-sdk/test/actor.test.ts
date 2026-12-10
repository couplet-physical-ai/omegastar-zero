import { afterEach, describe, expect, test } from "bun:test";

import { clearJwksCache, configure, hasPermission, refusal, verifyActor, verifyToken } from "../src/index";
import { createTestIssuer } from "../src/testing";

afterEach(() => {
  configure({});
  clearJwksCache();
});

describe("verifyActor", () => {
  test("reads the caller from a token the issuer signed", async () => {
    const issuer = createTestIssuer("hello");
    const token = issuer.mint({ sub: "p-1", email: "mara@example.com", name: "Mara", permissions: ["hello:write"], actor_type: "api_key", key_id: "k-1" });
    const actor = await verifyActor(token, issuer.options);
    expect(actor).toMatchObject({ id: "p-1", email: "mara@example.com", name: "Mara", permissions: ["hello:write"], type: "api_key", keyId: "k-1", module: "hello" });
    expect(actor?.claims.iss).toBe("omegastar-zero");
    const user = await verifyActor(issuer.mint(), issuer.options);
    expect(user && "keyId" in user).toBe(false);
  });

  test("reads the header from a Request, Headers and Node's header record", async () => {
    const issuer = createTestIssuer("hello");
    const token = issuer.mint();
    const sources = [
      new Request("http://x/", { headers: { "X-Omz-Actor": token } }),
      new Headers({ "x-omz-actor": token }),
      { "X-Omz-Actor": token },
      { "x-omz-actor": [token, "second"] },
      { headers: { "x-omz-actor": token } },
    ];
    for (const source of sources) expect((await verifyActor(source, issuer.options))?.id).toBe("00000000-0000-7000-8000-000000000001");
    expect(await verifyActor({}, issuer.options)).toBeNull();
    expect(await verifyActor(null, issuer.options)).toBeNull();
    expect(await verifyActor(new Headers(), issuer.options)).toBeNull();
  });

  test("refuses other keys, modules, issuers, times and shapes", async () => {
    const issuer = createTestIssuer("hello");
    const other = createTestIssuer("hello");
    const reasons: Array<[string, string]> = [
      [other.mint(), "the token's key is not in the key set"],
      [createTestIssuer("other").mint(), "the token's key is not in the key set"],
      [issuer.mint({ aud: "other" }), "the token is for module other, not hello"],
      [issuer.mint({ iss: "elsewhere" }), "the token was issued by elsewhere"],
      [issuer.mint({ expiresIn: -10 }), "the token expired"],
      ["a.b", "not a JWT"],
      ["a..c", "not a JWT"],
      [`${Buffer.from('{"alg":"none"}').toString("base64url")}.e30.x`, "the token is not EdDSA"],
      ["!!!.e30.x", "the token is not EdDSA"],
    ];
    for (const [token, reason] of reasons) {
      await expect(verifyToken(token, issuer.options)).rejects.toThrow(reason);
      expect(await verifyActor(token, issuer.options)).toBeNull();
    }
    const [head, body] = issuer.mint().split(".");
    const tampered = `${head}.${body}.${Buffer.alloc(64).toString("base64url")}`;
    await expect(verifyToken(tampered, issuer.options)).rejects.toThrow("bad signature");
    const notActor = issuer.mint({ permissions: [7 as unknown as string] });
    await expect(verifyToken(notActor, issuer.options)).rejects.toThrow("not an actor");
  });

  test("allows five seconds of clock difference either way", async () => {
    const issuer = createTestIssuer("hello");
    const token = issuer.mint();
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyActor(token, { ...issuer.options, now: now + 64 })).not.toBeNull();
    expect(await verifyActor(token, { ...issuer.options, now: now + 67 })).toBeNull();
    expect(await verifyActor(token, { ...issuer.options, now: now - 4 })).not.toBeNull();
    expect(await verifyActor(token, { ...issuer.options, now: now - 7 })).toBeNull();
  });

  test("the module comes from the options, then OMZ_MODULE_ID, else any module", async () => {
    const issuer = createTestIssuer("hello");
    const token = issuer.mint();
    const before = process.env.OMZ_MODULE_ID;
    try {
      process.env.OMZ_MODULE_ID = "other";
      expect(await verifyActor(token, { jwks: issuer.jwks })).toBeNull();
      process.env.OMZ_MODULE_ID = "hello";
      expect(await verifyActor(token, { jwks: issuer.jwks })).not.toBeNull();
      delete process.env.OMZ_MODULE_ID;
      expect(await verifyActor(token, { jwks: issuer.jwks })).not.toBeNull();
    } finally {
      if (before === undefined) delete process.env.OMZ_MODULE_ID;
      else process.env.OMZ_MODULE_ID = before;
    }
  });

  test("an installed issuer is trusted without options", async () => {
    const issuer = createTestIssuer("hello");
    expect(await verifyActor(issuer.mint(), { jwksUrl: "http://127.0.0.1:9/none" })).toBeNull();
    issuer.install();
    expect((await verifyActor(issuer.mint()))?.module).toBe("hello");
  });
});

describe("the key set URL", () => {
  test("is fetched once, again for an unknown key after 30 seconds, and kept ten minutes", async () => {
    const first = createTestIssuer("hello");
    const second = createTestIssuer("hello");
    let served = first.jwks;
    const urls: string[] = [];
    const fetcher = ((url: string) => {
      urls.push(url);
      return Promise.resolve(Response.json(served));
    }) as unknown as typeof fetch;
    const options = { jwksUrl: "http://omz/.well-known/jwks.json", moduleId: "hello", fetch: fetcher };
    expect(await verifyActor(first.mint(), options)).not.toBeNull();
    expect(await verifyActor(first.mint(), options)).not.toBeNull();
    expect(urls).toHaveLength(1);
    served = second.jwks;
    expect(await verifyActor(second.mint(), options)).toBeNull();
    expect(urls).toHaveLength(1);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31_000;
      expect(await verifyActor(second.mint(), options)).not.toBeNull();
      expect(urls).toHaveLength(2);
      Date.now = () => realNow() + 31_000 + 9 * 60_000;
      expect(await verifyActor(second.mint(), options)).not.toBeNull();
      expect(urls).toHaveLength(2);
      Date.now = () => realNow() + 31_000 + 11 * 60_000;
      expect(await verifyActor(second.mint(), options)).not.toBeNull();
      expect(urls).toHaveLength(3);
    } finally {
      Date.now = realNow;
    }
  });

  test("a failing key set or none at all verifies nothing", async () => {
    const issuer = createTestIssuer("hello");
    const down = (() => Promise.resolve(new Response("no", { status: 503 }))) as unknown as typeof fetch;
    await expect(verifyToken(issuer.mint(), { jwksUrl: "http://omz/jwks", fetch: down })).rejects.toThrow("answered HTTP 503");
    const before = process.env.OMZ_JWKS_URL;
    delete process.env.OMZ_JWKS_URL;
    try {
      await expect(verifyToken(issuer.mint(), {})).rejects.toThrow("no key set");
    } finally {
      if (before !== undefined) process.env.OMZ_JWKS_URL = before;
    }
    const odd = { keys: [{ kty: "RSA", kid: "x" }, { kty: "OKP", crv: "X25519", x: "AA" }] };
    await expect(verifyToken(issuer.mint(), { jwks: odd })).rejects.toThrow("not in the key set");
  });
});

describe("permissions", () => {
  test("admin holds every module permission and write holds read", async () => {
    const issuer = createTestIssuer("hello");
    const actor = async (permissions: string[]) => verifyActor(issuer.mint({ permissions }), issuer.options);
    const admin = await actor(["hello:admin"]);
    expect(hasPermission(admin, "hello:approve")).toBe(true);
    const writer = await actor(["hello:write"]);
    expect([hasPermission(writer, "hello:read"), hasPermission(writer, "hello:write"), hasPermission(writer, "hello:approve")]).toEqual([true, true, false]);
    const reader = await actor(["hello:read", "hello:greet"]);
    expect([hasPermission(reader, "hello:write"), hasPermission(reader, "hello:greet")]).toEqual([false, true]);
    expect(hasPermission(null, "hello:read")).toBe(false);
  });

  test("refusals name what is missing", async () => {
    const issuer = createTestIssuer("hello");
    const reader = await verifyActor(issuer.mint(), issuer.options);
    expect(refusal(null, [])).toMatchObject({ status: 401, body: { error: { code: "unauthorized" } } });
    expect(refusal(reader, ["hello:read"])).toBeNull();
    expect(refusal(reader, ["hello:write", "hello:greet"])).toMatchObject({
      status: 403,
      body: { error: { code: "forbidden", message: "this needs hello:write, hello:greet" } },
    });
  });
});
