//! `server.toml` and the other files setup keeps: what the daemon needs to start the same way again.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import {
  Config,
  deserializeJsonText,
  Secret,
  serde,
  SerdeError,
  type Service,
  string,
  toml,
} from "../../core/index.ts";
import { SetupError } from "./error.ts";
import { randomHex, readText, setupToken, writePrivate } from "./files.ts";

export const KEYCLOAK_URL = "http://127.0.0.1:8180/kc";
export const VAULT_URL = "http://127.0.0.1:8280/vault";
export const ZULIP_URL = "http://127.0.0.1:8380";
const KEYCLOAK_ADMIN = "admin";
const SECRETS_FILE = "secrets.json";

type Table = Record<string, unknown>;

function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/// Applies `change` to the TOML table in `path` (a missing file is an empty table) and writes it back, mode 0600.
function edit(path: string, change: (table: Table) => void): void {
  let table: Table;
  if (existsSync(path)) {
    const text = readText(path);
    let parsed: unknown;
    try {
      parsed = toml.parseToml(text);
    } catch (source) {
      throw new SetupError({ kind: "Toml", path, source });
    }
    table = isTable(parsed) ? parsed : {};
  } else {
    table = {};
  }
  change(table);
  writePrivate(path, toml.toTomlString(table));
}

function set(table: Table, section: string | undefined, key: string, value: unknown): void {
  let target = table;
  if (section !== undefined) {
    if (!Object.hasOwn(table, section)) table[section] = {};
    const inner = table[section];
    if (!isTable(inner)) return;
    target = inner;
  }
  target[key] = value;
}

/// What `omzero install` writes: a setup token when there is none, and the port when one is given.
export function init(path: string, port?: number, webDir?: string): void {
  let config: Config;
  try {
    config = Config.load(path);
  } catch (error) {
    throw new SetupError({
      kind: "Invalid",
      code: "invalid_config",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const token = config.setupToken === undefined ? setupToken() : undefined;
  edit(path, (table) => {
    if (token !== undefined) set(table, undefined, "setup_token", token);
    if (port !== undefined) set(table, undefined, "listen", `0.0.0.0:${port}`);
    if (webDir !== undefined) set(table, undefined, "web_dir", webDir);
  });
}

/// Fills in the bundled services' URLs, the generated admin credentials and a setup token where `config` lacks
/// them, and saves what it added to `path`.
export function complete(config: Config, path: string): void {
  const added: [string | undefined, string, string][] = [];
  if (config.setupToken === undefined) {
    const token = setupToken();
    config.setupToken = new Secret(token);
    added.push([undefined, "setup_token", token]);
  }
  const services: [string, Service, string, string | undefined, number][] = [
    ["keycloak", config.keycloak, KEYCLOAK_URL, KEYCLOAK_ADMIN, 24],
    ["vault", config.vault, VAULT_URL, undefined, 32],
    ["zulip", config.zulip, ZULIP_URL, undefined, 0],
  ];
  for (const [name, service, url, admin, passwordBytes] of services) {
    if (service.url === undefined) {
      service.url = url;
      added.push([name, "url", url]);
    }
    if (service.adminUser === undefined && admin !== undefined) {
      service.adminUser = admin;
      added.push([name, "admin_user", admin]);
    }
    if (service.adminPassword === undefined && passwordBytes > 0) {
      const password = randomHex(passwordBytes);
      service.adminPassword = new Secret(password);
      added.push([name, "admin_password", password]);
    }
  }
  if (added.length === 0) return;
  edit(path, (table) => {
    for (const [section, key, value] of added) set(table, section, key, value);
  });
}

export function saveDatabaseUrl(path: string, url: string): void {
  edit(path, (table) => {
    set(table, undefined, "database_url", url);
  });
}

/// Deletes `domain` from `path`; a file without one stays as it is.
export function removeDomain(path: string): void {
  edit(path, (table) => {
    delete table["domain"];
  });
}

export function saveDomain(path: string, domain: string): void {
  edit(path, (table) => {
    set(table, undefined, "domain", domain);
  });
}

/// `Secrets`'s `Deserialize`.
const SecretsSchema = serde(
  z.object({ zulip_key: string(), rabbitmq_password: string(), redis_password: string(), memcached_password: string() }),
  { name: "Secrets" },
);

/// Credentials only the containers use, generated once.
export class Secrets {
  constructor(
    readonly zulip_key: string,
    readonly rabbitmq_password: string,
    readonly redis_password: string,
    readonly memcached_password: string,
  ) {}

  static loadOrCreate(dataDir: string): Secrets {
    const path = join(dataDir, SECRETS_FILE);
    if (existsSync(path)) {
      const text = readText(path);
      let fields: z.output<typeof SecretsSchema>;
      try {
        fields = deserializeJsonText(text, SecretsSchema);
      } catch (source) {
        if (source instanceof SerdeError) throw new SetupError({ kind: "Json", path, source });
        throw source;
      }
      return new Secrets(fields.zulip_key, fields.rabbitmq_password, fields.redis_password, fields.memcached_password);
    }
    const secrets = new Secrets(randomHex(32), randomHex(24), randomHex(24), randomHex(24));
    writePrivate(path, JSON.stringify(secrets.toJSON(), null, 2));
    return secrets;
  }

  /// The serde shape, in field order.
  toJSON(): {
    zulip_key: string;
    rabbitmq_password: string;
    redis_password: string;
    memcached_password: string;
  } {
    return {
      zulip_key: this.zulip_key,
      rabbitmq_password: this.rabbitmq_password,
      redis_password: this.redis_password,
      memcached_password: this.memcached_password,
    };
  }

  /// `Debug`: never the values.
  toString(): string {
    return "Secrets(***)";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Secrets(***)";
  }
}
