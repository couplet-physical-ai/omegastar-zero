// `omzero login --api-key`: the key made in the app's Connect an agent tab is checked and saved in a profile
// of its own. The current profile, which the desktop app shares, stays as it is.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Profiles, Secret } from "../lib/profile/index.ts";
import { login } from "./account.ts";
import type { LoginArgs } from "./account.ts";
import { ParseError } from "./argv.ts";
import { parseCli } from "./commands.ts";
import { chain } from "./errors.ts";
import { selfSigned } from "./tests/support/tls.ts";

const KEY = "omz_k_agent";

let seen: string[] = [];
let refuseKeys = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    seen.push(`${req.method} ${pathname} ${req.headers.get("authorization") ?? "-"}`);
    if (pathname === "/api/auth/login" && req.method === "POST") return Response.json({ session: "omz_s_sess", user: {} });
    if (pathname === "/api/keys" && req.method === "POST") {
      if (refuseKeys) {
        return Response.json({ error: { code: "invalid_scopes", message: "member is not a scope", hint: "" } }, { status: 400 });
      }
      return Response.json({ id: "k1", token: "omz_k_person" }, { status: 201 });
    }
    if (pathname !== "/api/me" || req.method !== "GET") return new Response("", { status: 404 });
    if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
      return Response.json({ error: { code: "unauthorized", message: "sign-in required", hint: "" } }, { status: 401 });
    }
    return Response.json({ id: "p1", email: "ada@example.com", name: "Ada", roles: ["member"], permissions: [], photo_url: null });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

let home: string;
const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
beforeEach(() => {
  seen = [];
  home = mkdtempSync(join(tmpdir(), "omz-login-key-"));
  process.env.XDG_CONFIG_HOME = home;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function refused(argv: readonly string[]): string {
  try {
    parseCli(argv);
  } catch (error) {
    if (error instanceof ParseError) return error.code;
    throw error;
  }
  throw new Error(`parsed: ${argv.join(" ")}`);
}

const args = (extra: Partial<LoginArgs>): LoginArgs => ({ target: BASE, yes: false, passkey: false, google: false, ...extra });
const file = () => join(home, "omegastar-zero", "profiles.toml");

describe("login --api-key", () => {
  test("checks the key, saves it with no sign-in and makes the profile current when there is none", async () => {
    await login(args({ apiKey: KEY, profile: "work-agent", fingerprint: "ab".repeat(32) }));
    expect(seen).toEqual([`GET /api/me Bearer ${KEY}`]);
    const profiles = Profiles.loadFrom(file());
    expect(profiles.current).toBe("work-agent");
    const profile = profiles.profiles.get("work-agent");
    expect(profile?.url).toBe(BASE);
    expect(profile?.fingerprint).toBe("ab".repeat(32));
    expect(profile?.apiKey?.expose()).toBe(KEY);
    expect(profile?.session).toBeUndefined();
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  test("leaves the current profile, as the desktop app saved it, current", async () => {
    const before = new Profiles({ current: "default", profiles: [["default", { url: "https://203.0.113.7:7443", session: new Secret("omz_s_app") }]] });
    before.saveTo(file());
    await login(args({ apiKey: KEY }));
    const profiles = Profiles.loadFrom(file());
    expect(profiles.current).toBe("default");
    expect(profiles.profiles.get("default")?.session?.expose()).toBe("omz_s_app");
    expect(profiles.profiles.get("127.0.0.1")?.apiKey?.expose()).toBe(KEY);
  });

  test("keeps the fallback profile current when the file names none", async () => {
    new Profiles({ profiles: [["default", { url: "https://203.0.113.7:7443" }]] }).saveTo(file());
    await login(args({ apiKey: KEY, profile: "agent" }));
    expect(Profiles.loadFrom(file()).current).toBe("default");
  });

  test("saves nothing when the server refuses the key", async () => {
    const failed = await login(args({ apiKey: "omz_k_wrong" })).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(Error);
    expect(Profiles.loadFrom(file()).profiles.size).toBe(0);
  });
});

describe("parsing", () => {
  test("--api-key replaces --email and cannot be used with another way to sign in", () => {
    expect(parseCli(["login", "https://w.example", "--api-key", KEY, "--profile", "w-agent"]).command).toMatchObject({
      kind: "Login",
      value: { target: "https://w.example", apiKey: KEY, profile: "w-agent", passkey: false, google: false },
    });
    for (const other of [["--email", "a@b"], ["--passkey"], ["--google"]]) {
      expect(refused(["login", "u", "--api-key", KEY, ...other])).toBe("commander.conflictingOption");
    }
    // A password in the environment is not a way to sign in by itself, so it does not get in the way.
    expect(parseCli(["login", "u", "--api-key", KEY], { OMZ_PASSWORD: "pw" }).command).toMatchObject({ value: { apiKey: KEY } });
    // Nothing else changes: without --api-key, an email or a browser sign-in is still required.
    expect(refused(["login", "u"])).toBe("commander.missingMandatoryOptionValue");
  });
});

describe("login with a password", () => {
  test("says so on standard error when it makes another profile the current one", async () => {
    new Profiles({ current: "admin", profiles: [["admin", { url: "https://203.0.113.7:7443" }]] }).saveTo(file());
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await login(args({ email: "bo@example.com", password: "pw", profile: "member" }));
    } finally {
      process.stderr.write = write;
    }
    expect(Profiles.loadFrom(file()).current).toBe("member");
    expect(written.join("")).toContain("Commands now use profile member (before: admin). Switch back with `omzero profile use admin`.");
  });

  test("says nothing when there was no current profile", async () => {
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await login(args({ email: "bo@example.com", password: "pw", profile: "member" }));
    } finally {
      process.stderr.write = write;
    }
    expect(written.join("")).not.toContain("Commands now use");
  });
});

describe("login steps", () => {
  test("--api-key - reads the key from standard input, so it is not an argument", async () => {
    // A key file (`< key.txt`, a trailing newline) and `printf %s "$K" |` (none).
    for (const [profile, input] of [["piped", `${KEY}\n`], ["printf", KEY]] as const) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../main.ts"), "login", BASE, "--api-key", "-", "--profile", profile], {
        env: { ...process.env, XDG_CONFIG_HOME: home, HOME: home, OMZ_PROFILE: "", OMZ_URL: "" },
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).toBe(0);
      // The second profile is not made current, and login says so; nothing else is on standard error.
      expect(err).toBe(profile === "piped" ? "" : "The current profile stays piped. Use this one with OMZ_PROFILE=printf, or make it current with `omzero profile use printf`.\n");
      expect(Profiles.loadFrom(file()).profiles.get(profile)?.apiKey?.expose()).toBe(KEY);
    }
  });

  test("a refused API key says that signing in worked and making the key did not", async () => {
    refuseKeys = true;
    try {
      const failed = await login(args({ email: "bo@example.com", password: "pw" })).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(chain(failed)).toStartWith("signed in, but the server refused to make the profile's API key: 400 invalid_scopes");
    } finally {
      refuseKeys = false;
    }
    expect(Profiles.loadFrom(file()).profiles.size).toBe(0);
  });
});

describe("an empty --fingerprint", () => {
  test("pins nothing, as in v0.2.5, and a certificate error says so", async () => {
    const { cert, key } = selfSigned(["localhost"]);
    const tls = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch: () => new Response("{}") });
    try {
      const failed = await login(args({ target: `https://127.0.0.1:${tls.port}`, fingerprint: "", email: "bo@example.com", password: "pw" })).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(chain(failed)).toStartWith("--fingerprint is empty, so no certificate is pinned: pass the SHA-256 fingerprint, or --yes: ");
      expect(chain(failed)).toMatch(/certificate/i);
    } finally {
      await tls.stop(true);
    }
  });
});
