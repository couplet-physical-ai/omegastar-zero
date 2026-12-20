//! The "mcp_tools" tools and the generated "cli" commands of `tests/parity/golden/added-0.3.0.json`.
//! Both follow from the named operations (the file's "openapi" key) and the order the code serves them in.
//! An operation's MCP tool is its id with dots as underscores.
//! Its CLI command is its id with dots and underscores as spaces.
//!
//! `bun src/core/openapi-added.ts` rewrites these lists together with the "openapi" key.
//! `src/core/openapi-added.test.ts` checks that the file agrees.
//! Entries no operation makes stay as written, such as the CLI's hand-written `server google-lock-off`.
//! An entry keeps its reason and ref; a new one takes its module's line from ADDED_REASONS.

import { readFileSync } from "node:fs";

import { mergeOpenApi, newOpenApi, type OpenApi } from "../../core/index.ts";
import type { ModuleSpec } from "../../core/module.ts";
import { operations } from "./ops.ts";
import { Cache, refresh } from "./server.ts";

const GOLDEN = new URL("../../../../tests/parity/golden/", import.meta.url);

export interface AddedTool {
  name: string;
  after: string | null;
}

export interface AddedCommand {
  command: string;
  after?: string;
  /**
   * A hand-written command of omzero itself, kept as it is by the regeneration.
   * Its words may match an operation's generated command that a built-in command hides, as `setup retry` does.
   */
  builtin?: boolean;
  reason: string;
  ref: string;
}

/** An operation's CLI command: its id with dots and underscores as spaces, as cli/dynamic.ts spells it. */
const words = (id: string) => id.replace(/[._]/g, " ");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, GOLDEN), "utf8")) as T;
}

/**
 * The document the parity server serves: every built-in module, plus what the golden server held at run time.
 * No module declares those (the config API `parity-sample` and the service module `hello`); they come from the golden.
 */
export function servedWithRuntime(specs: readonly ModuleSpec[]): OpenApi {
  const doc = newOpenApi("Omegastar Zero", "<version>");
  for (const spec of specs) mergeOpenApi(doc, spec.openapi());
  const full = golden<OpenApi>("openapi.json");
  const builtIn = golden<OpenApi>("openapi-static.json");
  const paths = Object.entries(full.paths).filter(([path]) => !(path in builtIn.paths));
  const schemas = Object.entries(full.components?.schemas ?? {}).filter(([name]) => !(name in (builtIn.components?.schemas ?? {})));
  mergeOpenApi(doc, { ...newOpenApi("", ""), paths: Object.fromEntries(paths), components: { schemas: Object.fromEntries(schemas) } });
  return doc;
}

/** Each tool the served list has and v0.2.5's lacks, with the tool served right before it. */
export function addedTools(doc: OpenApi): AddedTool[] {
  const v025 = new Set(golden<{ served_order: string[] }>("mcp-tools.json").served_order);
  const served = (JSON.parse(refresh(new Cache(), doc).toolsText) as { name: string }[]).map((t) => t.name);
  return served.flatMap((name, i) => (v025.has(name) ? [] : [{ name, after: i === 0 ? null : (served[i - 1] ?? null) }]));
}

/**
 * The generated command of each named operation of a module v0.2.5 already had.
 * Each sits after the command listed right before it, since `omzero <module> --help` sorts a module's operations by id.
 * `named` holds the named operation ids. `isNew` tells the modules new since v0.2.5, whose listing has no golden.
 */
export function addedCommands(doc: OpenApi, named: readonly string[], isNew: (module: string) => boolean, current: readonly AddedCommand[], reasons: Record<string, string>): AddedCommand[] {
  const ops = operations(doc).map((op) => op.id);
  const want = new Set(named);
  const byCommand = new Map(current.map((c) => [c.command, c] as const));
  const generated = new Set(ops.map(words));
  const out: AddedCommand[] = [];
  for (const [i, id] of ops.entries()) {
    const module = id.split(".")[0] ?? "";
    if (!want.has(id) || isNew(module)) continue;
    const before = i > 0 ? ops[i - 1] : undefined;
    const sameModule = before !== undefined && before.split(".")[0] === module;
    const old = byCommand.get(words(id));
    out.push({
      command: words(id),
      ...(sameModule ? { after: words(before) } : {}),
      reason: old?.reason ?? reasons[module] ?? "",
      ref: old?.ref ?? `ADDED_SINCE_V025.${module}`,
    });
  }
  // Hand-written commands: whatever the file names that no operation generates, or marks built in.
  for (const c of current) if (c.builtin === true || !generated.has(c.command)) out.push(c);
  return out.toSorted((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));
}

/** One permission a module new since v0.2.5 brings, as the access catalog lists it. */
export interface AddedPermission {
  id: string;
  module: string;
  level: string;
  /** What it allows, for a permission beyond the three levels. */
  description?: string;
}

/** A permission role of a new permission: the role's name and the permissions it grants. */
export interface AddedPermissionRole {
  name: string;
  description: string;
  permissions: string[];
}

/** The "permissions" key: what the new modules add to the access catalog, the permission roles and the built-in roles. */
export interface AddedPermissions {
  catalog: AddedPermission[];
  permission_roles: AddedPermissionRole[];
  builtin_roles: Record<string, string[]>;
}

/**
 * The permissions of the modules new since v0.2.5, from the code.
 * `access` gives each new module's own access (extra permissions and role defaults; the three levels otherwise).
 * `plan` is identity's role plan of every built-in module, which holds the fixed `member` and `admin` sets.
 * Each built-in role gains exactly the new permissions the 0.3.0 defaults give it.
 * `admin` gains all of them. `member` and `guest` gain the planned ones and the module's own defaults.
 */
export function addedPermissions(
  added: readonly string[],
  access: (module: string) => { permissions: Record<string, string>; defaults: Record<string, string[]> },
  plan: readonly { name: string; composites: string[] }[],
): AddedPermissions {
  const levels = ["read", "write", "admin"];
  const catalog: AddedPermission[] = [];
  const roles: AddedPermissionRole[] = [];
  const builtin: Record<string, Set<string>> = { admin: new Set(), member: new Set(), guest: new Set() };
  for (const module of added.toSorted()) {
    const own = access(module);
    const extra = Object.keys(own.permissions).toSorted();
    for (const [i, level] of levels.entries()) {
      const id = `${module}:${level}`;
      catalog.push({ id, module, level });
      const granted = levels.slice(0, i + 1).map((l) => `${module}:${l}`);
      roles.push({ name: id, description: `omz ${id}`, permissions: level === "admin" ? [...granted, ...extra] : granted });
    }
    for (const id of extra) {
      const description = own.permissions[id] ?? "";
      catalog.push({ id, module, level: id.slice(module.length + 1), description });
      roles.push({ name: id, description, permissions: [id] });
    }
    for (const id of [...levels.map((l) => `${module}:${l}`), ...extra]) builtin.admin?.add(id);
    for (const [role, ids] of Object.entries(own.defaults)) for (const id of ids) builtin[role]?.add(id);
  }
  const mine = new Set(catalog.map((p) => p.id));
  for (const role of plan) {
    if (role.name === "member" || role.name === "guest") for (const id of role.composites) if (mine.has(id)) builtin[role.name]?.add(id);
  }
  const builtin_roles = Object.fromEntries(Object.entries(builtin).map(([k, v]) => [k, [...v].toSorted()]));
  return { catalog, permission_roles: roles, builtin_roles };
}
