import { describe, expect, it } from "vitest";

import type { BiometricState } from "../../mobile/native";
import { BiometricUnlock, biometryLabel, type Keychain, keychainAccount, parseUnlockKey } from "./biometric";
import { type Http, kdfFields, VaultApi } from "./bitwarden";
import { type Kdf, toBase64 } from "./crypto";
import bwCli from "./fixtures/bw-cli.json";
import { VaultSession, WrongPasswordError } from "./vault";

class FakeKeychain implements Keychain {
  state: BiometricState = { available: true, kind: "faceID" };
  secrets = new Map<string, string>();
  readFails: { code: string; message: string } | null = null;

  biometricState = async () => this.state;
  secretStore = async (account: string, secret: string) => {
    this.secrets.set(account, secret);
  };
  secretHas = async (account: string) => this.secrets.has(account);
  secretRead = async (account: string) => {
    if (this.readFails) throw this.readFails;
    const secret = this.secrets.get(account);
    if (secret === undefined) throw { code: "not_found", message: "Nothing is stored." };
    return secret;
  };
  secretDelete = async (account: string) => {
    this.secrets.delete(account);
  };
}

describe("Face ID unlock", () => {
  it("names the keychain entry by the normalized email", () => {
    expect(keychainAccount(" Ada@Example.com ")).toBe("passwords:ada@example.com");
  });

  it.each([
    ["faceID", "Face ID"],
    ["touchID", "Touch ID"],
    ["opticID", "Optic ID"],
    ["none", "passcode"],
  ] as const)("calls %s %s", (kind, label) => {
    expect(biometryLabel(kind)).toBe(label);
  });

  it("reads back only a whole key", () => {
    expect(parseUnlockKey('{"masterKey":"a","hash":"b"}')).toEqual({ masterKey: "a", hash: "b" });
    expect(parseUnlockKey('{"masterKey":"a"}')).toBeNull();
    expect(parseUnlockKey('{"masterKey":"","hash":"b"}')).toBeNull();
    expect(parseUnlockKey("[]")).toBeNull();
    expect(parseUnlockKey("null")).toBeNull();
    expect(parseUnlockKey("{")).toBeNull();
  });

  it("is off until turned on, and off again after", async () => {
    const keychain = new FakeKeychain();
    const bio = new BiometricUnlock(keychain);
    expect(await bio.state()).toEqual({ available: true, kind: "faceID" });
    expect(await bio.enabled("ada@example.com")).toBe(false);
    await bio.enable("ada@example.com", { masterKey: "bWs=", hash: "h" });
    expect(await bio.enabled("ADA@example.com")).toBe(true);
    expect(await bio.read("ada@example.com", "Unlock")).toEqual({ kind: "key", key: { masterKey: "bWs=", hash: "h" } });
    await bio.disable("ada@example.com");
    expect(await bio.enabled("ada@example.com")).toBe(false);
    expect(await bio.read("ada@example.com", "Unlock")).toEqual({ kind: "missing" });
  });

  it("is unavailable without biometrics or a passcode", async () => {
    const keychain = new FakeKeychain();
    keychain.state = { available: false, kind: "none" };
    expect(await new BiometricUnlock(keychain).state()).toBeNull();
    keychain.biometricState = async () => {
      throw new Error("no plugin");
    };
    expect(await new BiometricUnlock(keychain).state()).toBeNull();
    keychain.secretHas = async () => {
      throw new Error("no plugin");
    };
    expect(await new BiometricUnlock(keychain).enabled("ada@example.com")).toBe(false);
  });

  it("tells a cancel from a failure, and drops a corrupt entry", async () => {
    const keychain = new FakeKeychain();
    const bio = new BiometricUnlock(keychain);
    keychain.secrets.set(keychainAccount("ada@example.com"), "garbage");
    expect(await bio.read("ada@example.com", "Unlock")).toEqual({ kind: "missing" });
    expect(keychain.secrets.size).toBe(0);
    keychain.readFails = { code: "cancelled", message: "Cancelled." };
    expect(await bio.read("ada@example.com", "Unlock")).toEqual({ kind: "cancelled" });
    keychain.readFails = { code: "auth_failed", message: "Face ID or the passcode did not match." };
    expect(await bio.read("ada@example.com", "Unlock")).toEqual({ kind: "failed", message: "Face ID or the passcode did not match." });
  });
});

const USER_ID = "8d3c3a52-6b0c-4f0e-9d8f-2c1f4f6a9b10";
const jwt = (claims: object) => `e30.${toBase64(new TextEncoder().encode(JSON.stringify(claims))).replace(/=+$/, "")}.sig`;
type Account = (typeof bwCli.accounts)[number];

/** A vault server that accepts only `hash` at the token endpoint. */
function vault(account: Account, accept: () => string): { http: Http; hashes: string[] } {
  const hashes: string[] = [];
  const http: Http = async (method, path, _headers, body) => {
    if (path === "/identity/accounts/prelogin") return { status: 200, text: JSON.stringify(kdfFields(account.kdf as Kdf)) };
    if (path === "/identity/connect/token") {
      const hash = new URLSearchParams(body ?? "").get("password") ?? "";
      hashes.push(hash);
      if (hash !== accept()) return { status: 400, text: JSON.stringify({ error: "invalid_grant" }) };
      const tokens = { access_token: jwt({ sub: USER_ID }), refresh_token: "r", expires_in: 7200, Key: account.profile.key, PrivateKey: account.profile.privateKey };
      return { status: 200, text: JSON.stringify(tokens) };
    }
    return { status: 404, text: `${method} ${path}` };
  };
  return { http, hashes };
}

describe("unlocking with a kept key", () => {
  const account = bwCli.accounts[0] as Account;
  const device = { deviceId: "device", deviceName: "test" };

  it("opens the same vault the master password opens, without it", async () => {
    let accepted = "";
    const { http, hashes } = vault(account, () => accepted);
    const api = new VaultApi(http);
    const key = await VaultSession.unlockKey(api, account.email, account.password);
    accepted = key.hash;
    const session = await VaultSession.unlockWithKey(api, account.email, key, device);
    expect(session.userId).toBe(USER_ID);
    expect(session.email).toBe(account.email.toLowerCase());
    expect(hashes).toEqual([key.hash]);
    const byPassword = await VaultSession.unlock(api, account.email, account.password, device);
    expect(byPassword.userId).toBe(USER_ID);
  });

  it("calls a stale key a wrong password", async () => {
    const { http } = vault(account, () => "the new hash");
    const api = new VaultApi(http);
    const key = await VaultSession.unlockKey(api, account.email, account.password);
    await expect(VaultSession.unlockWithKey(api, account.email, key, device)).rejects.toThrow(WrongPasswordError);
  });
});
