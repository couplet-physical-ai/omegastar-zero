// `omzero logout`: deletes the key the server marks as the caller's own, never another one, and forgets the profile
// even when the key cannot be deleted.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Profiles, Secret } from "../lib/profile/index.ts";
import { logout } from "./account.ts";
import { parseCli } from "./commands.ts";

const OWN = "omz_k_own";
const OLD_SERVER = "omz_k_old";

let seen: string[] = [];
let keys: { id: string; name: string; current?: boolean }[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    seen.push(`${req.method} ${pathname}`);
    if (auth !== `Bearer ${OWN}` && auth !== `Bearer ${OLD_SERVER}`) {
      return Response.json({ error: { code: "unauthorized", message: "sign-in required", hint: "" } }, { status: 401 });
    }
    if (pathname === "/api/keys" && req.method === "GET") {
      const items = keys.map((key) => (auth === `Bearer ${OLD_SERVER}` ? { id: key.id, name: key.name } : key));
      return Response.json({ items });
    }
    const id = pathname.match(/^\/api\/keys\/(.+)$/)?.[1];
    if (id !== undefined && req.method === "DELETE") {
      keys = keys.filter((key) => key.id !== id);
      return new Response(null, { status: 204 });
    }
    return new Response("", { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

let home: string;
const saved = process.env.XDG_CONFIG_HOME;
let written: string[] = [];
const write = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  seen = [];
  written = [];
  keys = [
    { id: "k-other", name: "omzero 127.0.0.1", current: false },
    { id: "k-own", name: "omzero 127.0.0.1", current: true },
  ];
  home = mkdtempSync(join(tmpdir(), "omz-logout-"));
  process.env.XDG_CONFIG_HOME = home;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});
afterEach(() => {
  process.stderr.write = write;
  rmSync(home, { recursive: true, force: true });
  if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = saved;
});

const file = () => join(home, "omegastar-zero", "profiles.toml");
function profilesWith(url: string, key: string): void {
  new Profiles({
    current: "work",
    profiles: [
      ["work", { url, apiKey: new Secret(key) }],
      ["home", { url: "https://203.0.113.7:7443" }],
    ],
  }).saveTo(file());
}

describe("logout", () => {
  test("deletes only the key the server marks as current and forgets the profile", async () => {
    profilesWith(BASE, OWN);
    await logout(undefined);
    expect(seen).toEqual(["GET /api/keys", "DELETE /api/keys/k-own"]);
    expect(keys.map((key) => key.id)).toEqual(["k-other"]);
    const profiles = Profiles.loadFrom(file());
    expect([...profiles.profiles.keys()]).toEqual(["home"]);
    expect(profiles.current).toBeUndefined();
    expect(written.join("")).toContain('Deleted the profile\'s API key "omzero 127.0.0.1" on the server.');
  });

  test("deletes nothing when the server does not mark a key, and still forgets the profile", async () => {
    profilesWith(BASE, OLD_SERVER);
    await logout("work");
    expect(seen).toEqual(["GET /api/keys"]);
    expect(keys).toHaveLength(2);
    expect(Profiles.loadFrom(file()).profiles.has("work")).toBe(false);
    expect(written.join("")).toContain("It may remain");
  });

  test("forgets the profile when the key no longer works", async () => {
    profilesWith(BASE, "omz_k_gone");
    await logout("work");
    expect(Profiles.loadFrom(file()).profiles.has("work")).toBe(false);
    expect(written.join("")).toContain("no longer works");
  });

  test("forgets the profile when the server cannot be reached", async () => {
    profilesWith("http://127.0.0.1:1", OWN);
    await logout("work");
    expect(Profiles.loadFrom(file()).profiles.has("work")).toBe(false);
    expect(written.join("")).toContain("Could not reach the server");
    expect(written.join("")).toContain("It may remain");
  });

  test("an unknown profile is a usage error and changes nothing", async () => {
    profilesWith(BASE, OWN);
    await expect(logout("nope")).rejects.toThrow("no profile named nope");
    expect(Profiles.loadFrom(file()).profiles.size).toBe(2);
  });

  test("parses with and without a profile name", () => {
    expect(parseCli(["logout"]).command).toEqual({ kind: "Logout", name: undefined });
    expect(parseCli(["logout", "work"]).command).toEqual({ kind: "Logout", name: "work" });
  });
});
