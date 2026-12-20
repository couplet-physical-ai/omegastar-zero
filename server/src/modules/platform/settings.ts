// Platform settings live in `omz.settings` under `platform.<key>`. Each has a description and default.
// A field kind defines the values it accepts.
//
// Handlers use the module signature `(c, state) => Promise<Response>`.
// Other module files call `value` and `maxBatchOps`; both throw core's `OmzError`, as Rust's `?` does.

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  actorOf,
  audit,
  type Executor,
  json,
  type OmzEnv,
  OmzError,
  pathParam,
  serde,
  settings,
  sortKeys,
  value as anyValue,
} from "../../core/index.ts";
import { kindSchema } from "./apis/openapi.ts";
import { asU64, type FieldKind } from "./apis/spec.ts";
import { badAt, badError, check } from "./apis/values.ts";
import { body } from "./body.ts";
import { notFound, signedIn } from "./error.ts";
import type { Paged } from "./paged.ts";

export const MAX_BATCH_OPS = "apis.max_batch_ops";
export const URL_HOSTS = "plugins.url_hosts";
export const MAX_BUNDLE_MB = "plugins.max_bundle_mb";

interface Definition {
  key: string;
  description: string;
  kind: () => FieldKind;
  default: () => unknown;
}

const DEFINITIONS: readonly Definition[] = [
  {
    key: "workspace.name",
    description: "The name the app shows for this workspace.",
    kind: () => ({ type: "string", max: 80 }),
    default: () => "Omegastar Zero",
  },
  {
    key: "layout.home",
    description: "The layout address the app opens first, such as page:home; the first space when empty.",
    kind: () => ({ type: "string", max: 200 }),
    default: () => "",
  },
  {
    key: MAX_BATCH_OPS,
    description: "The most ops one _batch request of a config API may hold.",
    kind: () => ({ type: "integer", min: 1, max: 1000 }),
    default: () => 100,
  },
  {
    key: URL_HOSTS,
    description: "Hosts a remote plugin's URL may point at; any host when empty.",
    kind: () => ({ type: "array", items: { type: "string", max: 253 } }),
    default: () => [],
  },
  {
    key: MAX_BUNDLE_MB,
    description: "The largest plugin bundle upload, in MiB.",
    kind: () => ({ type: "integer", min: 1, max: 200 }),
    default: () => 20,
  },
  {
    key: "docs.blob_store",
    description:
      "Where Docs keeps new uploads: pg in the database, backed up with it; fs as files under " +
      "docs-blobs in the data directory, which then joins the backup set. Older files stay readable.",
    kind: () => ({ type: "enum", values: ["pg", "fs"] }),
    default: () => "pg",
  },
];

/** A platform setting: its value, default and the schema values must fit. */
export interface Setting {
  key: string;
  description: string;
  /** JSON Schema of the value. */
  schema: unknown;
  value: unknown;
  default: unknown;
}

export interface SettingValue {
  value: unknown;
}

/**
 * Core's serde layer reads `SettingValue` with a required `serde_json::Value`. The value may be `null`.
 * A missing `value` reports ``missing field `value` ``.
 * Values retain serde_json's representation, so `2.0` stays a float.
 */
export const SettingValueSchema = serde(z.object({ value: anyValue() }), { name: "SettingValue" });

function definition(key: string): Definition {
  const found = DEFINITIONS.find((d) => d.key === key);
  if (found === undefined) throw notFound("setting");
  return found;
}

function storedKey(key: string): string {
  return `platform.${key}`;
}

async function read(conn: Executor, def: Definition): Promise<Setting> {
  const stored = await settings.get<unknown>(conn, storedKey(def.key));
  const fallback = def.default();
  return {
    key: def.key,
    description: def.description,
    schema: sortKeys(kindSchema(def.kind())),
    value: sortKeys(stored === undefined ? structuredClone(fallback) : stored),
    default: sortKeys(fallback),
  };
}

/** The current value of `key`, stored or default. */
export async function value(conn: Executor, key: string): Promise<unknown> {
  return (await read(conn, definition(key))).value;
}

/** [`MAX_BATCH_OPS`] as a count. */
export async function maxBatchOps(conn: Executor): Promise<bigint> {
  const current = await value(conn, MAX_BATCH_OPS);
  // `Value::as_u64` then `usize::try_from` (64-bit: always fits): a non-negative integer, exact (never a float
  // such as `1.0`, an `F64` here), else 1.
  return asU64(current) ?? 1n;
}

/** `GET /api/v1/platform/settings` (`platform.settings.list`): the platform settings with their values and schemas. */
export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  signedIn(actorOf(c));
  const pool = state.db().pool();
  const items: Setting[] = [];
  for (const def of DEFINITIONS) items.push(await read(pool, def));
  const page: Paged<Setting> = { items, next_cursor: null };
  return json(c, page);
}

/** `GET /api/v1/platform/settings/{key}` (`platform.settings.get`): one platform setting. */
export async function get(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const key = pathParam(c, "key");
  signedIn(actor);
  const pool = state.db().pool();
  return json(c, await read(pool, definition(key)));
}

/** `PUT /api/v1/platform/settings/{key}` (`platform.settings.set`): sets a platform setting (admin). */
export async function set(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor: Actor = actorOf(c);
  const key = pathParam(c, "key");
  const input = await body(c, SettingValueSchema);
  actor.require("platform:admin");
  const def = definition(key);
  if (input.value === null) {
    throw badError(badAt("value", "must not be null; DELETE resets a setting"));
  }
  const checked = check("value", def.kind(), input.value);
  if (!checked.ok) throw badError(checked.error);
  const stored = checked.value;
  const setting = await state.db().transaction(async (tx) => {
    await settings.set(tx, storedKey(def.key), stored);
    await audit.record(tx, actor, "platform.settings.set", `platform/settings/${key}`, { value: stored });
    return read(tx, def);
  });
  return json(c, setting);
}

/** `DELETE /api/v1/platform/settings/{key}` (`platform.settings.reset`): resets a setting to its default (admin). */
export async function reset(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const key = pathParam(c, "key");
  actor.require("platform:admin");
  const def = definition(key);
  const setting = await state.db().transaction(async (tx) => {
    try {
      await tx.unsafe("DELETE FROM omz.settings WHERE key = $1", [storedKey(def.key)]);
    } catch (error) {
      throw OmzError.from(error);
    }
    await audit.record(tx, actor, "platform.settings.reset", `platform/settings/${key}`, {});
    return read(tx, def);
  });
  return json(c, setting);
}
