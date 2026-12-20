// Agents reach a module only through its OpenAPI operations: each operation id is an MCP tool (`.` as `_`)
// and an `omzero` command. A route a module mounts without an operation is invisible to both. So this test lists
// the routes of the v0.3.0 modules (Drive, Expenses, Sign with its NDAs, Tasks with assignees). It checks that each one
// has an operation, apart from the few that are streams, engine webhooks or public pages on purpose.

import { describe, expect, test } from "bun:test";

import type { ModuleSpec } from "../core/index.ts";
import { releaseModules } from "../core/openapi-testing.ts";
import { testState } from "../core/testing.ts";
import { operations } from "../modules/mcp/ops.ts";
import { all } from "./modules.ts";

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

/** Routes served without an operation on purpose: live streams and rooms, engine webhooks, public share pages. */
const NOT_TOOLS: Readonly<Record<string, readonly string[]>> = {
  drive: ["GET /api/v1/drive/items/{id}/live"],
  expenses: [],
  sign: ["GET /api/v1/sign/events", "POST /api/v1/sign/hooks", "GET /api/v1/sign/shared/{token}"],
  tasks: ["GET /api/v1/tasks/events", "POST /api/v1/tasks/hooks/kaneo"],
};

/** The v0.3.0 operations agents must have as tools and commands. */
const REQUIRED: Readonly<Record<string, readonly string[]>> = {
  drive: [
    "drive.items_list",
    "drive.items_get",
    "drive.files_upload",
    "drive.files_content",
    "drive.files_replace",
    "drive.items_delete",
    "drive.shares_list",
    "drive.shares_create",
    "drive.shares_update",
    "drive.shares_delete",
    "drive.versions_list",
    "drive.versions_content",
    "drive.versions_restore",
  ],
  expenses: [
    "expenses.list",
    "expenses.create",
    "expenses.get",
    "expenses.update",
    "expenses.delete",
    "expenses.receipts.add",
    "expenses.receipts.download",
    "expenses.receipts.delete",
  ],
  sign: ["sign.nda_list", "sign.nda_send", "sign.nda_sent_get"],
  tasks: ["tasks.assignee_add", "tasks.assignee_remove"],
};

function specOf(id: string): ModuleSpec {
  const found = all().find((spec) => spec.id === id);
  if (found === undefined) throw new Error(`module ${id} is not compiled in`);
  return found;
}

/** `METHOD /path` for every route the module mounts, with Hono's `:param` written as OpenAPI's `{param}`. */
function mounted(spec: ModuleSpec): Set<string> {
  const app = spec.routes(testState([spec]));
  const found = new Set<string>();
  for (const route of app.routes) {
    if (route.method === "ALL") continue; // middleware
    found.add(`${route.method} ${route.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)(\{[^}]*\})?/g, "{$1}")}`);
  }
  return found;
}

/** `METHOD /path` to operation id, for every operation in the module's document. */
function described(spec: ModuleSpec): Map<string, string | undefined> {
  const doc = JSON.parse(JSON.stringify(spec.openapi())) as { paths: Record<string, Record<string, unknown>> };
  const found = new Map<string, string | undefined>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const op = item[method] as { operationId?: unknown } | undefined;
      if (op === undefined) continue;
      found.set(`${method.toUpperCase()} ${path}`, typeof op.operationId === "string" ? op.operationId : undefined);
    }
  }
  return found;
}

describe("agent surfaces of the v0.3.0 modules", () => {
  for (const id of Object.keys(NOT_TOOLS)) {
    test(`${id}: every mounted route is an operation with a ${id}. id`, () => {
      const spec = specOf(id);
      const routes = mounted(spec);
      const ops = described(spec);
      const skipped = new Set(NOT_TOOLS[id]);
      const invisible = [...routes].filter((route) => !skipped.has(route) && !ops.has(route)).toSorted();
      expect(invisible).toEqual([]);
      // The exceptions stay real routes, so the list cannot hide a renamed one.
      expect([...skipped].filter((route) => !routes.has(route))).toEqual([]);
      const unrouted = [...ops.keys()].filter((op) => !routes.has(op)).toSorted();
      expect(unrouted).toEqual([]);
      const unnamed = [...ops].filter(([, opId]) => opId === undefined || !opId.startsWith(`${id}.`));
      expect(unnamed).toEqual([]);
    });

    test(`${id}: the v0.3.0 operations are MCP tools`, () => {
      const tools = new Set(operations(JSON.parse(JSON.stringify(specOf(id).openapi()))).map((op) => op.toolName()));
      const missing = (REQUIRED[id] ?? []).filter((opId) => !tools.has(opId.replaceAll(".", "_")));
      expect(missing).toEqual([]);
    });
  }

  test("tool names stay unique across every compiled-in module", () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const spec of all()) {
      for (const op of operations(JSON.parse(JSON.stringify(spec.openapi())))) {
        const other = seen.get(op.toolName());
        if (other !== undefined && other !== op.id) clashes.push(`${other} / ${op.id}`);
        seen.set(op.toolName(), op.id);
      }
    }
    expect(clashes).toEqual([]);
  });

  // The merged document keeps the first module's schema of a name, so a clash gives agents the wrong fields.
  // v0.2.5's modules share some names, as they did then; a module added in a checkout may share none.
  test("a module added in a checkout names its schemas apart from every other module", () => {
    const release = releaseModules();
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const spec of all()) {
      for (const name of Object.keys(spec.openapi().components?.schemas ?? {})) {
        const other = owner.get(name);
        if (other === undefined) owner.set(name, spec.id);
        else if (other !== spec.id && !(release.has(other) && release.has(spec.id))) clashes.push(`${name}: ${other} and ${spec.id}`);
      }
    }
    expect(clashes).toEqual([]);
  });
});
