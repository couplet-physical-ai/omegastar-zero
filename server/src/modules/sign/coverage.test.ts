// Every Sign route is agent-operable and has an operation id.
// Each id provides an MCP tool on `/mcp` and a command in `omzero`.
// The operation table below lists the complete API from `contract/sign.md`.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { type OmzEnv, onError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";

const { spec } = await import("./index.ts");

const BASE = "/api/v1/sign";

/** Method, path under `BASE`, operation id. */
const TABLE: readonly (readonly [string, string, string])[] = [
  ["GET", "/info", "sign.info"],
  ["GET", "/documents", "sign.documents_list"],
  ["POST", "/documents", "sign.documents_create"],
  ["GET", "/documents/{id}", "sign.documents_get"],
  ["PATCH", "/documents/{id}", "sign.documents_update"],
  ["DELETE", "/documents/{id}", "sign.documents_delete"],
  ["PUT", "/documents/{id}/recipients", "sign.recipients_set"],
  ["PUT", "/documents/{id}/fields", "sign.fields_set"],
  ["POST", "/documents/{id}/send", "sign.documents_send"],
  ["GET", "/documents/{id}/links", "sign.documents_links"],
  ["POST", "/documents/{id}/remind", "sign.documents_remind"],
  ["POST", "/documents/{id}/void", "sign.documents_void"],
  ["GET", "/documents/{id}/file", "sign.documents_file"],
  ["GET", "/documents/{id}/audit", "sign.documents_audit"],
  ["GET", "/waiting", "sign.waiting_list"],
  ["GET", "/documents/{id}/shares", "sign.shares_list"],
  ["POST", "/documents/{id}/shares", "sign.shares_create"],
  ["DELETE", "/shares/{share_id}", "sign.shares_revoke"],
  ["GET", "/templates", "sign.templates_list"],
  ["POST", "/templates", "sign.templates_create"],
  ["GET", "/templates/{id}", "sign.templates_get"],
  ["PATCH", "/templates/{id}", "sign.templates_update"],
  ["DELETE", "/templates/{id}", "sign.templates_delete"],
  ["PUT", "/templates/{id}/recipients", "sign.template_recipients_set"],
  ["PUT", "/templates/{id}/fields", "sign.template_fields_set"],
  ["POST", "/templates/{id}/use", "sign.templates_use"],
  ["GET", "/templates/{id}/file", "sign.templates_file"],
  ["POST", "/templates/{id}/public-link", "sign.public_link_create"],
  ["PATCH", "/templates/{id}/public-link", "sign.public_link_update"],
  ["DELETE", "/templates/{id}/public-link", "sign.public_link_delete"],
  ["GET", "/admin/status", "sign.admin_status"],
  ["POST", "/admin/install", "sign.admin_install"],
  ["POST", "/admin/enable", "sign.admin_enable"],
  ["POST", "/admin/disable", "sign.admin_disable"],
  ["POST", "/admin/remove", "sign.admin_remove"],
  ["POST", "/admin/reconfigure", "sign.admin_reconfigure"],
  ["POST", "/admin/sync", "sign.admin_sync"],
  ["GET", "/admin/certificate", "sign.admin_certificate_get"],
  ["PUT", "/admin/certificate", "sign.admin_certificate_set"],
  ["DELETE", "/admin/certificate", "sign.admin_certificate_reset"],
  ["GET", "/nda", "sign.nda_list"],
  ["POST", "/nda", "sign.nda_create"],
  ["GET", "/nda/{kind}", "sign.nda_get"],
  ["PATCH", "/nda/{kind}", "sign.nda_update"],
  ["DELETE", "/nda/{kind}", "sign.nda_delete"],
  ["POST", "/nda/{kind}/reset", "sign.nda_reset"],
  ["POST", "/nda/{kind}/preview", "sign.nda_preview"],
  ["POST", "/nda/{kind}/send", "sign.nda_send"],
  ["GET", "/nda-settings", "sign.nda_settings_get"],
  ["PUT", "/nda-settings", "sign.nda_settings_set"],
  ["GET", "/documents/{id}/nda", "sign.nda_sent_get"],
];

/**
 * Routes served on purpose without an operation id: the live stream for open screens, the engine's webhooks
 * and the public share links.
 */
const NOT_TOOLS: readonly (readonly [string, string])[] = [
  ["GET", "/events"],
  ["POST", "/hooks"],
  ["GET", "/shared/{token}"],
];

/** The `POST`s that only read, flagged `x-omz-read-only`. */
const READ_ONLY_POSTS: readonly string[] = ["sign.nda_preview"];

/** Operations that stop something or overwrite it, so MCP clients ask before running them. */
const DESTRUCTIVE: readonly string[] = [
  "sign.documents_void",
  "sign.admin_disable",
  "sign.admin_remove",
  "sign.admin_certificate_reset",
  "sign.nda_reset",
];

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

interface Op {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  pathParams: string[];
  destructive: boolean;
  readOnly: boolean;
}

type Json = Record<string, unknown>;

function document(): Json {
  return JSON.parse(JSON.stringify(spec().openapi())) as Json;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The operations the way omz-mcp and the CLI read them: every method with an `operationId`, by id. */
function operations(doc: Json): Map<string, Op> {
  const found = new Map<string, Op>();
  const paths = doc["paths"] as Record<string, Json>;
  for (const path of Object.keys(paths).toSorted()) {
    const item = paths[path] as Json;
    for (const method of METHODS) {
      const op = item[method] as Json | undefined;
      if (op === undefined) continue;
      const id = op["operationId"];
      if (typeof id !== "string") continue;
      const params = [...list(item["parameters"]), ...list(op["parameters"])]
        .filter((p) => (p as Json)["in"] === "path")
        .map((p) => (p as Json)["name"])
        .filter((name): name is string => typeof name === "string");
      expect(found.has(id), `${id} is used twice`).toBe(false);
      found.set(id, {
        method: method.toUpperCase(),
        path,
        summary: text(op["summary"]),
        description: text(op["description"]),
        tags: list(op["tags"]).filter((t): t is string => typeof t === "string"),
        pathParams: [...new Set(params)].toSorted(),
        destructive: op["x-omz-destructive"] === true,
        readOnly: op["x-omz-read-only"] === true,
      });
    }
  }
  return new Map([...found].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function templateParams(path: string): string[] {
  const names = path
    .split("/")
    .filter((seg) => seg.startsWith("{") && seg.endsWith("}"))
    .map((seg) => seg.slice(1, -1));
  return [...new Set(names)].toSorted();
}

/** The MCP tool name omz-mcp gives an operation. */
function toolName(id: string): string {
  return id.replaceAll(".", "_");
}

/** The command words `omzero` prints for an operation. */
function commandWords(id: string): string[] {
  return id
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter((w) => w !== "");
}

function normalize(value: string): string {
  return value.replace(/[_-]/g, ".").replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The operation `omzero` runs for `words`: the longest leading run that names an operation id. */
function find(ids: readonly string[], words: readonly string[]): [string, number] | null {
  for (let n = words.length; n >= 1; n -= 1) {
    const name = normalize(words.slice(0, n).join("."));
    const id = ids.find((candidate) => normalize(candidate) === name);
    if (id !== undefined) return [id, n];
  }
  return null;
}

function filled(path: string): string {
  return path
    .split("/")
    .map((seg) =>
      seg === "{id}" ? "7" : seg === "{share_id}" ? "00000000-0000-7000-8000-000000000000" : seg === "{token}" ? "abc" : seg,
    )
    .join("/");
}

/** The module's router as axum served it: unmatched routes answer 404 with an empty body. */
function router(): Hono<OmzEnv> {
  const state = testState([spec()]);
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  });
  app.route("/", spec().routes(state));
  app.notFound((c) => c.body(null, 404));
  return app;
}

/** A route the router does not have answers 404 or 405 with an empty body; a handler that refuses says why. */
function routed(code: number, body: Uint8Array): boolean {
  return !(code === 404 || code === 405) || body.length > 0;
}

describe("coverage", () => {
  test("the operations are exactly the table", () => {
    const ops = operations(document());
    const listed = new Set(TABLE.map(([m, p, id]) => `${m} ${BASE}${p} ${id}`));
    const served = new Set([...ops].map(([id, op]) => `${op.method} ${op.path} ${id}`));
    const missing = [...listed].filter((x) => !served.has(x));
    const extra = [...served].filter((x) => !listed.has(x));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
    expect(TABLE.length).toBe(51);
  });

  test("every operation explains itself to an agent", () => {
    for (const [id, op] of operations(document())) {
      expect(op.summary.trim() !== "", `${id}: no summary`).toBe(true);
      expect([...op.description].length >= 80, `${id}: description under 80 characters: ${op.description}`).toBe(
        true,
      );
      expect([id, op.tags]).toEqual([id, ["sign"]]);
      expect([id, op.pathParams]).toEqual([id, templateParams(op.path)]);
    }
  });

  test("every operation has a valid unique mcp tool", () => {
    const tools = new Set<string>();
    for (const id of operations(document()).keys()) {
      const tool = toolName(id);
      expect(tool.startsWith("sign_"), tool).toBe(true);
      expect(tool.length >= 1 && tool.length <= 64 && /^[A-Za-z0-9_-]+$/.test(tool), `${tool} is not a valid MCP tool name`).toBe(
        true,
      );
      expect(tools.has(tool), `${tool} twice`).toBe(false);
      tools.add(tool);
    }
    expect(tools.size).toBe(TABLE.length);
  });

  test("every operation has a cli command that finds it", () => {
    const ops = operations(document());
    const ids = [...ops.keys()];
    for (const [id, op] of ops) {
      const words = commandWords(id);
      const fixed = words.length;
      words.push(...op.pathParams.map((p) => `<${p}>`));
      expect([id, find(ids, words)]).toEqual([id, [id, fixed]]);
      const dashed = ["sign", id.replace(/^(sign\.)*/, "").replaceAll("_", "-")];
      expect([`${id} dashed`, find(ids, dashed)]).toEqual([`${id} dashed`, [id, 2]]);
    }
  });

  test("mcp hints follow the method and the destructive list", () => {
    const ops = operations(document());
    for (const [id, op] of ops) {
      expect([id, op.readOnly]).toEqual([id, READ_ONLY_POSTS.includes(id)]);
      expect([id, op.destructive]).toEqual([id, DESTRUCTIVE.includes(id)]);
    }
    for (const id of DESTRUCTIVE) {
      const op = ops.get(id);
      expect(op, `${id} missing`).toBeDefined();
      expect([id, op?.method === "GET"]).toEqual([id, false]);
    }
  });

  test("the router serves every operation and nothing undocumented", async () => {
    const app = router();
    const ops = operations(document());
    const documented = new Set([...ops.values()].map((op) => `${op.method} ${op.path}`));
    const exempt = new Set(NOT_TOOLS.map(([m, p]) => `${m} ${BASE}${p}`));
    const paths = new Set([...documented, ...exempt].map((key) => key.slice(key.indexOf(" ") + 1)));
    for (const path of [...paths].toSorted()) {
      for (const lower of METHODS) {
        const method = lower.toUpperCase();
        const key = `${method} ${path}`;
        const response = await app.request(filled(path), { method });
        const body = new Uint8Array(await response.arrayBuffer());
        const code = response.status;
        if (documented.has(key)) {
          expect(routed(code, body), `${key} has an operation id but no route: ${code}`).toBe(true);
        } else if (exempt.has(key)) {
          expect(routed(code, body), `${key} should still be served: ${code}`).toBe(true);
        } else {
          expect(
            routed(code, body),
            `${key} is served without an operation id, so agents cannot reach it: ${code}`,
          ).toBe(false);
        }
      }
    }
  });
});
