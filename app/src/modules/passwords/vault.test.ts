import { describe, expect, it } from "vitest";

import { type CipherJson, type Http, MemberStatus, type SyncJson, VaultApi, kdfFields, parseKdf } from "./bitwarden";
import {
  CryptoError,
  type Kdf,
  SymmetricKey,
  decrypt,
  decryptBuffer,
  decryptText,
  deriveMasterKey,
  encrypt,
  encryptBuffer,
  randomBytes,
  generateKeyPair,
  rsaDecrypt,
  rsaEncrypt,
  stretchMasterKey,
  toBase64,
} from "./crypto";
import bwCli from "./fixtures/bw-cli.json";
import { type Item, VaultSession, decryptCipher, emptyItem, encryptItem, makeRegistration, tokenSubject } from "./vault";

const USER_ID = "8d3c3a52-6b0c-4f0e-9d8f-2c1f4f6a9b10";
const jwt = (claims: object) => `e30.${toBase64(new TextEncoder().encode(JSON.stringify(claims))).replace(/=+$/, "")}.sig`;

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

/** A Vaultwarden stand-in: answers by path, records every call. */
function fakeVault(routes: Record<string, (call: Call) => { status?: number; body?: unknown }>): { http: Http; calls: Call[] } {
  const calls: Call[] = [];
  const http: Http = async (method, path, headers, body) => {
    const call = { method, path, headers, body };
    calls.push(call);
    const route = routes[`${method} ${path.split("?")[0]}`];
    if (!route) return { status: 404, text: "" };
    const answer = route(call);
    return { status: answer.status ?? 200, text: answer.body === undefined ? "" : JSON.stringify(answer.body) };
  };
  return { http, calls };
}

type Account = (typeof bwCli.accounts)[number];

function accountVault(account: Account) {
  return fakeVault({
    "POST /identity/accounts/prelogin": () => ({ body: kdfFields(account.kdf as Kdf) }),
    "POST /identity/connect/token": () => ({
      body: { access_token: jwt({ sub: USER_ID }), refresh_token: "r", expires_in: 7200, Key: account.profile.key, PrivateKey: account.profile.privateKey },
    }),
    "GET /api/sync": () => ({
      body: {
        profile: { id: USER_ID, email: account.email, name: "Fixture", ...account.profile },
        collections: account.collections,
        ciphers: account.ciphers,
      } satisfies SyncJson,
    }),
  });
}

const device = { deviceId: "device", deviceName: "test" };
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

describe("items the official Bitwarden CLI encrypted", () => {
  it.each(bwCli.accounts)("decrypt for $email ($kdf.type)", async (account) => {
    const { http } = accountVault(account);
    const session = await VaultSession.unlock(new VaultApi(http), account.email, account.password, device);
    const data = await session.sync();
    const shown = data.items.map((item) => ({
      name: item.name,
      username: item.username,
      password: item.password,
      uri: item.uris[0] ?? "",
      notes: item.notes,
      shared: item.organizationId !== null,
    }));
    const expected = account.expected.map((item) => ({
      name: item.name,
      username: "username" in item ? item.username : "",
      password: "password" in item ? item.password : "",
      uri: "uri" in item ? item.uri : "",
      notes: item.notes,
      shared: item.name === "Shared printer",
    }));
    expect(shown.toSorted(byName)).toEqual(expected.toSorted(byName));
    expect(data.organizations.map((org) => org.name)).toEqual(account.profile.organizations.map((org) => org.name));
    expect(data.collections.map((c) => c.name)).toEqual(account.collections.length ? ["General"] : []);
    expect(session.userId).toBe(USER_ID);
  });

  it("refuses a wrong master password", async () => {
    const account = bwCli.accounts[0] as Account;
    const { http } = accountVault(account);
    await expect(VaultSession.unlock(new VaultApi(http), account.email, "not the password", device)).rejects.toThrow(CryptoError);
  });
});

describe("item encryption", () => {
  const full: Item = {
    ...emptyItem("login"),
    id: "c1",
    name: "Router",
    username: "root",
    password: "pw",
    uris: ["https://192.0.2.1", "ssh://192.0.2.1"],
    notes: "line one\nline two",
    totp: "JBSWY3DPEHPK3PXP",
    fields: [{ type: 0, name: "pin", value: "1234", linkedId: null }],
    history: [{ password: "old", lastUsedDate: "2026-01-01T00:00:00.000Z" }],
  };

  it("round-trips every field through the Bitwarden JSON", async () => {
    const key = SymmetricKey.generate();
    const body = await encryptItem(full, key, USER_ID);
    expect(body).toMatchObject({ type: 1, encryptedFor: USER_ID, secureNote: null, organizationId: null });
    expect(JSON.stringify(body)).not.toContain("root");
    const back = await decryptCipher({ ...(body as unknown as CipherJson), id: "c1" }, key);
    expect(back).toEqual({ ...full, revisionDate: null });
  });

  it("writes secure notes without a login and names untitled items", async () => {
    const key = SymmetricKey.generate();
    const body = await encryptItem({ ...emptyItem("note"), notes: "n" }, key, USER_ID);
    expect(body).toMatchObject({ type: 2, login: null, secureNote: { type: 0 }, fields: [], passwordHistory: [] });
    const back = await decryptCipher({ ...(body as unknown as CipherJson), id: "n1" }, key);
    expect([back.kind, back.name, back.notes, back.username]).toEqual(["note", "Untitled", "n", ""]);
  });

  it("opens ciphers that carry their own key", async () => {
    const owner = SymmetricKey.generate();
    const own = SymmetricKey.generate();
    const body = (await encryptItem(full, own, USER_ID)) as unknown as CipherJson;
    const cipher = { ...body, id: "c1", key: await encrypt(own.bytes(), owner) };
    expect((await decryptCipher(cipher, owner)).password).toBe("pw");
  });
});

describe("the Bitwarden API client", () => {
  it("registers with the verification token Vaultwarden hands back", async () => {
    const { http, calls } = fakeVault({
      "POST /identity/accounts/register/send-verification-email": () => ({ body: "token-123" }),
      "POST /identity/accounts/register/finish": () => ({ body: { object: "registerFinish" } }),
    });
    const registration = await makeRegistration(" Ada@Example.com ", "Ada", "a long master password", { type: "pbkdf2", iterations: 5000 });
    await new VaultApi(http).register(registration);
    const finish = JSON.parse(calls[1]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(finish).toSorted()).toEqual(
      ["email", "emailVerificationToken", "kdf", "kdfIterations", "kdfMemory", "kdfParallelism", "key", "keys", "masterPasswordHash", "masterPasswordHint", "name"].toSorted(),
    );
    expect(finish).toMatchObject({ email: "ada@example.com", emailVerificationToken: "token-123", kdf: 0, kdfIterations: 5000 });
    expect(calls.map((call) => call.headers["X-Vault-Authorization"])).toEqual([undefined, undefined]);
  });

  it("sends the token in the configured header and refreshes it once on 401", async () => {
    let syncs = 0;
    const { http, calls } = fakeVault({
      "POST /identity/connect/token": (call) => ({
        body: { access_token: call.body?.includes("refresh_token") ? "second" : "first", refresh_token: "r", Key: "", PrivateKey: "", expires_in: 1 },
      }),
      "GET /api/sync": () => {
        syncs += 1;
        return syncs === 1 ? { status: 401 } : { body: { ok: true } };
      },
    });
    const vault = new VaultApi(http, "Authorization");
    await vault.login("a@example.com", "hash", "d", "n");
    await vault.sync();
    const syncCalls = calls.filter((call) => call.path.startsWith("/api/sync"));
    expect(syncCalls.map((call) => call.headers.Authorization)).toEqual(["Bearer first", "Bearer second"]);
    const login = new URLSearchParams(calls[0]?.body);
    expect([login.get("grant_type"), login.get("password"), login.get("scope")]).toEqual(["password", "hash", "api offline_access"]);
  });

  it("turns Vaultwarden's error bodies into messages", async () => {
    const { http } = fakeVault({
      "GET /api/sync": () => ({ status: 400, body: { message: "Cipher is not write accessible" } }),
      "DELETE /api/ciphers/x": () => ({ status: 500 }),
    });
    const vault = new VaultApi(http);
    await expect(vault.sync()).rejects.toMatchObject({ status: 400, message: "Cipher is not write accessible" });
    await expect(vault.deleteCipher("x")).rejects.toMatchObject({ status: 500, message: "vault answered 500" });
  });

  it.each([
    [{ kdf: 0, kdfIterations: 600000 }, { type: "pbkdf2", iterations: 600000 }],
    [{ kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 }, { type: "argon2id", iterations: 3, memory: 64, parallelism: 4 }],
  ])("reads the KDF settings %j", (body, kdf) => {
    expect(parseKdf(body)).toEqual(kdf);
    expect(parseKdf(kdfFields(kdf as Kdf))).toEqual(kdf);
  });

  it("reads the user id from an access token", () => {
    expect(tokenSubject(jwt({ sub: USER_ID, name: "ü" }))).toBe(USER_ID);
    expect(() => tokenSubject(jwt({ name: "x" }))).toThrow(/no user/);
  });
});

describe("files and an item's own key", () => {
  const fileKey = randomBytes(64);
  const withFile: Item = { ...emptyItem("login"), id: "c1", name: "Router", password: "pw", attachments: [{ id: "a1", fileName: "config.txt", key: fileKey, size: "12" }] };
  type Sealed = Record<string, { fileName: string; key: string }>;
  const asCipher = (body: Record<string, unknown>): CipherJson => ({
    ...(body as unknown as CipherJson),
    id: "c1",
    attachments: Object.entries((body.attachments2 ?? {}) as Sealed).map(([id, file]) => ({ id, ...file, size: "12" })),
  });

  it("keeps an item's own key and seals its files with it when saved", async () => {
    const owner = SymmetricKey.generate();
    const own = SymmetricKey.generate();
    const item = { ...withFile, cipherKey: own };
    const body = await encryptItem(item, owner, USER_ID);
    expect(toBase64(await decrypt(body.key as string, owner))).toBe(toBase64(own.bytes()));
    expect(await decryptText(body.name as string, own)).toBe("Router");
    const sealed = (body.attachments2 as Sealed).a1;
    expect(toBase64(await decrypt(sealed?.key ?? "", own))).toBe(toBase64(fileKey));
    expect(await decryptText(sealed?.fileName ?? "", own)).toBe("config.txt");
    const back = await decryptCipher({ ...asCipher(body), key: body.key as string }, owner);
    expect(back).toEqual({ ...item, revisionDate: null });
  });

  it("moving an item to Shared seals its files' keys with the organization key, so members open them", async () => {
    const owner = await generateKeyPair();
    const orgKey = SymmetricKey.generate();
    let shared: { cipher: Record<string, unknown>; collectionIds: string[] } | null = null;
    const { http } = fakeVault({
      "PUT /api/ciphers/c1/share": (call) => {
        shared = JSON.parse(call.body ?? "{}");
        return { body: {} };
      },
    });
    const session = await sessionWithOrg(http, owner.privateKey, await rsaEncrypt(orgKey.bytes(), owner.publicKey));
    const file = await encryptBuffer(new TextEncoder().encode("secret file"), SymmetricKey.fromBytes(fileKey));
    await session.share(withFile, "org", ["col"]);
    const sent = shared as unknown as { cipher: Record<string, unknown>; collectionIds: string[] };
    expect(sent.collectionIds).toEqual(["col"]);
    const opened = await decryptCipher({ ...asCipher(sent.cipher), organizationId: "org" }, orgKey);
    expect(opened.name).toBe("Router");
    expect(opened.attachments[0]?.fileName).toBe("config.txt");
    const memberFileKey = SymmetricKey.fromBytes(opened.attachments[0]?.key ?? new Uint8Array());
    expect(new TextDecoder().decode(await decryptBuffer(file, memberFileKey))).toBe("secret file");
    await expect(decryptBuffer(file, SymmetricKey.generate())).rejects.toThrow(CryptoError);
  });

  it("refuses to move an old-format file it cannot seal again, and keeps one when an item key covers it", async () => {
    const owner = await generateKeyPair();
    const orgKey = SymmetricKey.generate();
    const { http, calls } = fakeVault({ "PUT /api/ciphers/c1/share": () => ({ body: {} }) });
    const session = await sessionWithOrg(http, owner.privateKey, await rsaEncrypt(orgKey.bytes(), owner.publicKey));
    const legacy = { ...withFile, attachments: [{ id: "a0", fileName: "old.bin", key: null, size: "1" }] };
    await expect(session.share(legacy, "org", [])).rejects.toThrow(/old format/);
    expect(calls.some((call) => call.path.endsWith("/share"))).toBe(false);
    await session.share({ ...legacy, cipherKey: SymmetricKey.generate() }, "org", []);
    const sent = JSON.parse(calls.find((call) => call.path.endsWith("/share"))?.body ?? "{}") as { cipher: Record<string, unknown> };
    expect(sent.cipher.attachments2).toEqual({});
  });
});

describe("admitting people to Shared", () => {
  it("invites the missing and wraps the org key for every accepted member", async () => {
    const member = await generateKeyPair();
    const orgKey = SymmetricKey.generate();
    const owner = await generateKeyPair();
    const confirmed: Record<string, string> = {};
    let invited: unknown = null;
    const members = [
      { id: "m-owner", userId: USER_ID, email: "owner@example.com", name: null, status: MemberStatus.Confirmed, type: 0 },
      { id: "m-bo", userId: "u-bo", email: "Bo@example.com", name: null, status: MemberStatus.Accepted, type: 2 },
      { id: "m-ivy", userId: null, email: "ivy@example.com", name: null, status: MemberStatus.Invited, type: 2 },
    ];
    const { http } = fakeVault({
      "GET /api/organizations/org/users": () => ({ body: { data: members } }),
      "POST /api/organizations/org/users/invite": (call) => {
        invited = JSON.parse(call.body ?? "{}");
        return {};
      },
      "GET /api/users/u-bo/public-key": () => ({ body: { publicKey: toBase64(member.publicKey) } }),
      "POST /api/organizations/org/users/m-bo/confirm": (call) => {
        confirmed["m-bo"] = (JSON.parse(call.body ?? "{}") as { key: string }).key;
        return {};
      },
    });
    const session = await sessionWithOrg(http, owner.privateKey, await rsaEncrypt(orgKey.bytes(), owner.publicKey));
    const count = await session.admit("org", ["owner@example.com", "bo@example.com", " New@Example.com"], ["col"]);
    expect(count).toBe(1);
    expect(invited).toMatchObject({ emails: ["new@example.com"], type: 2, collections: [{ id: "col", readOnly: false }] });
    expect(toBase64(await rsaDecrypt(confirmed["m-bo"] ?? "", member.privateKey))).toBe(toBase64(orgKey.bytes()));
  });
});

/** An unlocked session whose profile holds `orgKeyForOwner` for organization `org`. */
async function sessionWithOrg(http: Http, ownerPrivateKey: Uint8Array, orgKeyForOwner: string): Promise<VaultSession> {
  const userKey = SymmetricKey.generate();
  const kdf: Kdf = { type: "pbkdf2", iterations: 5000 };
  const stretched = await stretchMasterKey(await deriveMasterKey("pw", "owner@example.com", kdf));
  const Key = await encrypt(userKey.bytes(), stretched);
  const PrivateKey = await encrypt(ownerPrivateKey, userKey);
  const wrapped: Http = async (method, path, headers, body) => {
    if (path === "/identity/connect/token") {
      return { status: 200, text: JSON.stringify({ access_token: jwt({ sub: USER_ID }), refresh_token: "r", expires_in: 1, Key, PrivateKey }) };
    }
    if (path === "/identity/accounts/prelogin") return { status: 200, text: JSON.stringify(kdfFields(kdf)) };
    if (path.startsWith("/api/sync")) {
      const sync = {
        profile: { id: USER_ID, email: "owner@example.com", name: null, key: Key, privateKey: PrivateKey, organizations: [{ id: "org", name: "Shared", key: orgKeyForOwner, type: 0, status: 2 }] },
        collections: [],
        ciphers: [],
      };
      return { status: 200, text: JSON.stringify(sync) };
    }
    return http(method, path, headers, body);
  };
  const session = await VaultSession.unlock(new VaultApi(wrapped), "owner@example.com", "pw", device);
  await session.sync();
  return session;
}
