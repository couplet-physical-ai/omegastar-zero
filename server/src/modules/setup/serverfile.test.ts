import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  Config,
  Secret,
} from "../../core/index.ts";

import {
  complete,
  init,
  KEYCLOAK_URL,
  removeDomain,
  saveDatabaseUrl,
  saveDomain,
  Secrets,
  VAULT_URL,
  ZULIP_URL,
} from "./serverfile.ts";
import { SetupError } from "./error.ts";

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-serverfile-"));
}

/// The config with every secret shown, for `assert_eq!` on configs.
function snapshot(value: unknown): unknown {
  if (value instanceof Secret) return { secret: value.expose() };
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(snapshot);
  if (typeof (value as { toString?: unknown }).toString === "function" && value.constructor.name === "SocketAddr") {
    return String(value);
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) out[key] = snapshot(inner);
  return out;
}

describe("serverfile", () => {
  test("complete fills and saves only what is missing", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "server.toml");
      writeFileSync(path, 'listen = "0.0.0.0:7443"\n[vault]\nadmin_password = "mine"\n');
      const config = Config.load(path);
      complete(config, path);

      expect(config.keycloak.url).toBe(KEYCLOAK_URL);
      expect(config.keycloak.adminUser).toBe("admin");
      expect(config.keycloak.adminPassword?.expose().length).toBe(48);
      expect(config.vault.url).toBe(VAULT_URL);
      expect(config.vault.adminPassword?.equals(new Secret("mine"))).toBe(true);
      expect(config.zulip.url).toBe(ZULIP_URL);
      expect(config.zulip.adminUser).toBeUndefined();
      expect(config.zulip.adminPassword).toBeUndefined();
      expect(config.setupToken).toBeDefined();

      const reloaded = Config.load(path);
      expect(snapshot(reloaded)).toEqual(snapshot(config));
      expect(statSync(path).mode & 0o777).toBe(0o600);

      const again = reloaded.clone();
      complete(again, path);
      expect(snapshot(again)).toEqual(snapshot(reloaded));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("init keeps the token and sets the port", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "server.toml");
      init(path, undefined, undefined);
      const first = Config.load(path);
      expect(first.listen.port).toBe(7443);
      expect(first.webDir).toBeUndefined();
      init(path, 8443, "/srv/web");
      const second = Config.load(path);
      expect(second.setupToken?.expose()).toBe(first.setupToken?.expose() as string);
      expect(second.setupToken).toBeDefined();
      expect(second.listen.toString()).toBe("0.0.0.0:8443");
      expect(second.webDir).toBe("/srv/web");
      writeFileSync(path, "listen = 7\n");
      expect(() => init(path, undefined, undefined)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("database and domain land in the file", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "server.toml");
      writeFileSync(path, '[keycloak]\nurl = "http://kc"\n');
      saveDatabaseUrl(path, "postgres://u:p@db/omz");
      saveDomain(path, "work.example.com");
      const config = Config.load(path);
      expect(config.databaseUrl?.equals(new Secret("postgres://u:p@db/omz"))).toBe(true);
      expect(config.domain).toBe("work.example.com");
      expect(config.keycloak.url).toBe("http://kc");
      writeFileSync(path, "not = [toml");
      expect(() => saveDomain(path, "x.example.com")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("container secrets are made once", () => {
    const dir = tempdir();
    try {
      const first = Secrets.loadOrCreate(dir);
      const second = Secrets.loadOrCreate(dir);
      expect(second).toEqual(first);
      expect(first.redis_password).not.toBe(first.rabbitmq_password);
      expect(inspect(first)).toBe("Secrets(***)");
      expect(String(first)).toBe("Secrets(***)");
      writeFileSync(join(dir, "secrets.json"), "{");
      expect(() => Secrets.loadOrCreate(dir)).toThrow(`invalid JSON in ${join(dir, "secrets.json")}`);
      // Each field is a `String`. A stored number, including `1.0`, is refused as a `Json` error for the file.
      // The parser error is the source. Truncated objects and short sequences are refused too.
      const path = join(dir, "secrets.json");
      const refusedJson = (): void => {
        let refused: unknown;
        try {
          Secrets.loadOrCreate(dir);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(SetupError);
        const variant = (refused as SetupError).variant;
        expect(variant.kind).toBe("Json");
        expect((variant as { path: string }).path).toBe(path);
        expect((variant as { source: unknown }).source).toBeInstanceOf(Error);
      };
      writeFileSync(path, '{"zulip_key":1.0,"rabbitmq_password":"a","redis_password":"b","memcached_password":"c"}');
      refusedJson();
      writeFileSync(path, "{");
      refusedJson();
      writeFileSync(path, '["k","r"]');
      refusedJson();
      // A sequence of all four strings is a struct, as serde reads it.
      writeFileSync(path, '["k","r","s","m"]');
      expect(Secrets.loadOrCreate(dir).toJSON()).toEqual({
        zulip_key: "k",
        rabbitmq_password: "r",
        redis_password: "s",
        memcached_password: "m",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The bytes Rust wrote (no Rust twin): toml's `Table::to_string` and serde_json's pretty printer.
  test("files keep the Rust bytes", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "server.toml");
      writeFileSync(path, 'domain = "old.example.com"\n[keycloak]\nurl = "http://kc"\n');
      saveDatabaseUrl(path, "postgres://db/omz");
      expect(readFileSync(path, "utf8")).toBe(
        'database_url = "postgres://db/omz"\ndomain = "old.example.com"\n\n[keycloak]\nurl = "http://kc"\n',
      );
      removeDomain(path);
      expect(readFileSync(path, "utf8")).toBe('database_url = "postgres://db/omz"\n\n[keycloak]\nurl = "http://kc"\n');
      const secrets = Secrets.loadOrCreate(dir);
      const text = readFileSync(join(dir, "secrets.json"), "utf8");
      expect(text).toBe(
        `{\n  "zulip_key": "${secrets.zulip_key}",\n  "rabbitmq_password": "${secrets.rabbitmq_password}",\n  "redis_password": "${secrets.redis_password}",\n  "memcached_password": "${secrets.memcached_password}"\n}`,
      );
      expect(secrets.zulip_key).toMatch(/^[0-9a-f]{64}$/);
      expect(secrets.memcached_password).toMatch(/^[0-9a-f]{48}$/);
      expect(statSync(join(dir, "secrets.json")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
