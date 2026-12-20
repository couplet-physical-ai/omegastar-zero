//! The "openapi" key of `tests/parity/golden/added-0.3.0.json`.
//! It holds what `ADDED_SINCE_V025` and `MODULES_ADDED_SINCE_V025` name, with each addition's place in the served document.
//! The parity checker reads that file (it depends on nothing outside tests/parity); `openapi-added.test.ts`
//! keeps it equal to what this builds from the code. Rewrite it with `bun src/core/openapi-added.ts`, which also
//! rewrites the MCP tools and CLI commands of the named operations (`modules/mcp/added-golden.ts`).

import { readFileSync, writeFileSync } from "node:fs";

import type { AddedCommand } from "../modules/mcp/added-golden.ts";
import type { ModuleSpec } from "./module.ts";
import { mergeOpenApi, newOpenApi, serializeOpenApi } from "./openapi.ts";
import { ADDED_SINCE_V025, MODULES_ADDED_SINCE_V025, propertyHolder, schemaAt } from "./openapi-testing.ts";

/** The shared golden file of the 0.3.0 additions; other keys (MCP, frames, CLI) belong to other checks. */
export const ADDED_GOLDEN = new URL("../../../tests/parity/golden/added-0.3.0.json", import.meta.url);

/** Why each module's additions exist, one line each (release-note wording). */
export const ADDED_REASONS: Record<string, string> = {
  expenses: "The Expenses module, new as a whole.",
  drive: "The Drive module, new as a whole.",
  crm: "The CRM module, new as a whole.",
  audit: "The Audit module, new as a whole: the audit log, read only.",
  access:
    "The Google-only lock: read, set and test it (access.google_lock_get, access.google_lock_set, access.google_lock_test). " +
    "API keys list whether they follow their owner, which modules they cannot reach and which one makes the request " +
    "(follows_owner, cannot_reach, current).",
  people: "people.delete takes an optional receiver for the person's Drive files, answered with 400 or 502 only when given.",
  tasks: "Several assignees per task.",
  docs: "Every page answer carries the page's labels.",
  platform: "A plugin space may say whether it is a sidebar group.",
  sign: "NDA and MNDA wording, preview and send; documents waiting for your signature.",
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

function obj(value: Json | undefined): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function arr(value: Json | undefined): Json[] {
  return Array.isArray(value) ? value : [];
}

/** The document `/api/openapi.json` serves with every built-in module enabled and nothing installed, as JSON. */
export function servedStatic(specs: readonly ModuleSpec[]): Obj {
  const doc = newOpenApi("Omegastar Zero", "<version>");
  for (const spec of specs) mergeOpenApi(doc, spec.openapi());
  return JSON.parse(serializeOpenApi(doc)) as Obj;
}

/** One named added path with the operations the code serves under it (method → operationId). */
export interface AddedPath {
  path: string;
  operations: Record<string, string>;
}

/**
 * One added property. `at` is the JSON pointer of its object inside the schema, absent for the schema itself.
 * `member` is the `allOf` index of the part that holds it, or null. `required_after` is its place in `required`.
 */
export interface AddedProperty {
  schema: string;
  at?: string;
  name: string;
  member: number | null;
  required: boolean;
  /** The `required` entry right before it (null: the first); only when `required`. */
  required_after?: string | null;
}

/** One added parameter of an operation and the parameter (`<in> <name>`) right before it. */
export interface AddedParameter {
  operation: string;
  in: string;
  name: string;
  required: boolean;
  after: string | null;
}

export interface AddedModule {
  reason: string;
  paths?: AddedPath[];
  schemas?: string[];
  tags?: { name: string; after: string | null }[];
  properties?: AddedProperty[];
  parameters?: AddedParameter[];
  responses?: Record<string, string[]>;
}

export interface OpenApiAdded {
  about: string;
  modules_added: string[];
  modules: Record<string, AddedModule>;
}

const ABOUT =
  "OpenAPI additions of 0.3.0 on top of v0.2.5, generated from ADDED_SINCE_V025 and MODULES_ADDED_SINCE_V025 " +
  "(server/src/core/openapi-testing.ts) and the served document; server/src/core/openapi-added.test.ts keeps it equal. " +
  "The checker removes exactly these from the actual document after checking each one is there, in its place " +
  "(map keys in key order; tags, parameters and required entries right after the named one), and compares the rest with the golden.";

function operation(doc: Obj, key: string): Obj {
  const space = key.indexOf(" ");
  return obj(obj(obj(doc.paths)[key.slice(space + 1)])[key.slice(0, space).toLowerCase()]);
}

/**
 * Builds the "openapi" value from the named additions and the code's served document.
 * `served`: the modules the server serves, when not every one.
 * A new module it does not serve, such as a dormant built-in module, adds nothing.
 */
export function openApiAdded(doc: Obj, served?: ReadonlySet<string>): OpenApiAdded {
  const modules: Record<string, AddedModule> = {};
  const schemas = obj(obj(doc.components).schemas);
  const absent = (id: string) => served !== undefined && MODULES_ADDED_SINCE_V025.includes(id) && !served.has(id);
  for (const [id, added] of Object.entries(ADDED_SINCE_V025)) {
    if (absent(id)) continue;
    const out: AddedModule = { reason: ADDED_REASONS[id] ?? "" };
    if (added.paths !== undefined) {
      out.paths = added.paths.map((path) => {
        const item = obj(obj(doc.paths)[path]);
        const operations: Record<string, string> = {};
        for (const method of METHODS) {
          const op = item[method];
          if (op !== undefined) operations[method] = String(obj(op).operationId ?? "");
        }
        return { path, operations };
      });
    }
    if (added.schemas !== undefined) out.schemas = [...added.schemas];
    if (added.tags !== undefined) {
      const names = arr(doc.tags).map((tag) => String(obj(tag).name));
      out.tags = added.tags.map((name) => {
        const i = names.indexOf(name);
        return { name, after: i > 0 ? (names[i - 1] ?? null) : null };
      });
    }
    if (added.properties !== undefined) {
      out.properties = [];
      for (const [key, names] of Object.entries(added.properties)) {
        const { schema, at: inner } = propertyHolder(key);
        const top = obj(schemaAt(schemas[schema], inner) as Json | undefined);
        const members = arr(top.allOf).map(obj);
        for (const name of names) {
          const index = members.findIndex((part) => Object.hasOwn(obj(part.properties), name));
          const member = Object.hasOwn(obj(top.properties), name) || index < 0 ? null : index;
          const holder = member === null ? top : (members[member] ?? {});
          const required = arr(holder.required).map(String);
          const at = required.indexOf(name);
          out.properties.push({
            schema,
            ...(inner === "" ? {} : { at: inner }),
            name,
            member,
            required: at >= 0,
            ...(at >= 0 ? { required_after: at > 0 ? (required[at - 1] ?? null) : null } : {}),
          });
        }
      }
    }
    if (added.parameters !== undefined) {
      out.parameters = [];
      for (const [key, names] of Object.entries(added.parameters)) {
        const params = arr(operation(doc, key).parameters).map(obj);
        for (const name of names) {
          const i = params.findIndex((p) => p.name === name);
          const p = params[i] ?? {};
          const before = i > 0 ? params[i - 1] : undefined;
          out.parameters.push({
            operation: key,
            in: String(p.in ?? ""),
            name,
            required: p.required === true,
            after: before === undefined ? null : `${String(before.in)} ${String(before.name)}`,
          });
        }
      }
    }
    if (added.responses !== undefined) out.responses = structuredClone(added.responses);
    modules[id] = out;
  }
  return { about: ABOUT, modules_added: MODULES_ADDED_SINCE_V025.filter((id) => !absent(id)), modules };
}

/** The golden file as it is now (`{}` when it does not exist yet). */
export function readAddedGolden(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(ADDED_GOLDEN, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * The golden file with every generated part rewritten from the code: the "openapi" key, the MCP tools of the named
 * operations and their generated CLI commands. Hand-written parts (tool input properties, CLI options, module rows,
 * frame insertions, hand-written commands) stay as they are.
 */
export async function regenerated(specs: readonly ModuleSpec[]): Promise<Record<string, unknown>> {
  const { addedCommands, addedPermissions, addedTools, servedWithRuntime } = await import("../modules/mcp/added-golden.ts");
  const { rolePlan } = await import("../modules/identity/bootstrap.ts");
  const drive = await import("../modules/drive/sso.ts");
  const { apiAccess } = await import("../modules/platform/apis/access.ts");
  const current = readAddedGolden();
  const openapi = openApiAdded(servedStatic(specs), new Set(specs.map((spec) => spec.id)));
  const named = Object.values(openapi.modules).flatMap((m) => (m.paths ?? []).flatMap((p) => Object.values(p.operations)));
  const doc = servedWithRuntime(specs);
  const mcp = obj(current.mcp_tools as Json);
  const cli = obj(current.cli as Json);
  const commands = addedCommands(doc, named, (id) => openapi.modules_added.includes(id), arr(cli.commands) as unknown as AddedCommand[], ADDED_REASONS);
  const builtIn = specs.map((spec) => spec.id);
  const own = (module: string) => (module === "drive" ? drive.access() : { permissions: {}, defaults: {} });
  const perms = obj(current.permissions as Json);
  return {
    ...current,
    // The other keys of "permissions" (about, restored) are written by hand and stay.
    permissions: {
      ...perms,
      ...addedPermissions(openapi.modules_added, own, rolePlan(builtIn)),
      // A template for each config API a v0.2.5 server holds, with <slug> for its slug.
      config_api: {
        per: "Each config API the server holds when it starts as 0.3.0, archived ones included; <slug> is its slug.",
        ...addedPermissions(["x.<slug>"], () => apiAccess("<slug>"), []),
        reason: "Config-API permissions can be granted to roles and people; v0.2.5 answered 400 unknown_permission. Admins hold them as they hold every permission.",
        ref: "platform 3d148557, e80a0fcd; CHANGELOG Modules: config-API permissions",
      },
    },
    mcp_tools: { ...mcp, tools: addedTools(doc) },
    cli: { ...cli, commands },
    openapi,
  };
}

if (import.meta.main) {
  const { all } = (await import("../server/modules.ts")) as { all: () => ModuleSpec[] };
  writeFileSync(ADDED_GOLDEN, `${JSON.stringify(await regenerated(all()), null, 2)}\n`);
}
