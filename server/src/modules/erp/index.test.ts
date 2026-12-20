import { describe, expect, test } from "bun:test";

import "./test-support.ts";
import { Hono } from "hono";

import { Actor, OmzError, type OmzEnv } from "../../core/index.ts";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { APPROVE, PARTS, access, routes, spec } from "./index.ts";

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

// Operations of the document as `METHOD path`, with Hono's `:name` for utoipa's `{name}`.
function operations(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [path, item] of Object.entries(spec().openapi().paths)) {
    for (const method of METHODS) {
      const operation = (item as Record<string, { operationId?: string } | undefined>)[method];
      if (operation !== undefined) {
        found.set(`${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/gu, ":$1")}`, operation.operationId ?? "");
      }
    }
  }
  return found;
}

// Routes Rust served without an operation in the document: the ERP calls the hook endpoint, not people or agents.
const UNDOCUMENTED = ["POST /api/v1/erp/hooks"];

function segments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}

describe("erp", () => {
  test("the module declares its approve permission", () => {
    const module = spec();
    expect(module.id).toBe("erp");
    expect(module.name).toBe("ERP");
    const declared = access();
    expect(declared.id).toBe("erp");
    expect(Object.hasOwn(declared.permissions, APPROVE)).toBe(true);
    expect(Object.keys(declared.defaults)).toEqual([]);
  });

  test("every route fits beside the others", () => {
    const state = testState([spec()]);
    expect(PARTS.length).toBe(8);
    const app = routes(state);
    expect(app.routes.length).toBeGreaterThan(0);
  });

  test("every operation has a stable erp id", () => {
    const ids = [...operations().values()].filter((id) => id !== "").toSorted();
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id.startsWith("erp."))).toBe(true);
    for (const wanted of [
      "erp.info",
      "erp.customers_create",
      "erp.invoices_pay",
      "erp.payments_cancel",
      "erp.reports_run",
      "erp.suppliers_delete",
      "erp.customers_update",
      "erp.customers_delete",
      "erp.items_delete",
      "erp.pos_delete",
      "erp.bills_delete",
      "erp.invoices_delete",
      "erp.comments_delete",
    ]) {
      expect(ids).toContain(wanted);
    }
    expect(ids.length).toBeGreaterThanOrEqual(63);
    expect(ids.some((id) => id.includes("backup"))).toBe(false);
  });

  // Not a Rust test: the fragment generated from the zod schemas is v0.2.5's utoipa output, byte for byte.
  test("openapi fragment", () => expectOpenApiMatchesGolden(spec()));

  // Not a Rust test: every operation has a route, and every route an operation.
  test("operations and routes match", () => {
    const app = routes(testState([spec()]));
    const served = new Set(
      app.routes
        .filter((route) => route.method !== "ALL")
        .map((route) => `${route.method} ${route.path}`),
    );
    const documented = new Set(operations().keys());
    expect([...documented].filter((op) => !served.has(op)).toSorted()).toEqual([]);
    expect([...served].filter((route) => !documented.has(route)).toSorted()).toEqual(UNDOCUMENTED);
  });

  // This checks Hono's route selection against axum's router behavior.
  // Matchit prefers a fixed segment to a `{name}` segment at the same position and backtracks if no route remains.
  // Axum returns 405 when the best path does not support the method.
  // Probes substitute every fixed segment used at a `{name}` position.
  test("every path reaches the handler axum gave it", async () => {
    const templates = new Map<string, Set<string>>();
    for (const op of [...operations().keys(), ...UNDOCUMENTED]) {
      const [method = "", path = ""] = op.split(" ");
      templates.set(path, (templates.get(path) ?? new Set()).add(method));
    }
    const fixed = new Map<number, Set<string>>();
    for (const path of templates.keys()) {
      segments(path).forEach((segment, index) => {
        if (!segment.startsWith(":")) fixed.set(index, (fixed.get(index) ?? new Set()).add(segment));
      });
    }
    const probes = new Set<string>();
    for (const path of templates.keys()) {
      let built: string[][] = [[]];
      segments(path).forEach((segment, index) => {
        const options = segment.startsWith(":") ? ["x1", ...(fixed.get(index) ?? [])] : [segment];
        built = built.flatMap((head) => options.map((option) => [...head, option]));
      });
      for (const parts of built) probes.add(`/${parts.join("/")}`);
    }
    function axum(method: string, path: string): string | null {
      const wanted = segments(path);
      const fits = [...templates.keys()].filter((template) => {
        const have = segments(template);
        return have.length === wanted.length && have.every((s, i) => s.startsWith(":") || s === wanted[i]);
      });
      const rank = (template: string): string =>
        segments(template)
          .map((segment) => (segment.startsWith(":") ? "1" : "0"))
          .join("");
      const best = fits.toSorted((a, b) => rank(a).localeCompare(rank(b)))[0];
      if (best === undefined) return "404";
      return templates.get(best)?.has(method) === true ? `${method} ${best}` : "405";
    }
    const recorder = new Hono<OmzEnv>();
    for (const route of routes(testState([spec()])).routes) {
      if (route.method === "ALL") continue;
      recorder.on(route.method, route.path, (c) => c.text(`${route.method} ${route.path}`));
    }
    const app = moduleApp(testState([{ ...spec(), routes: () => recorder }]));
    const wrong: string[] = [];
    for (const path of probes) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const wanted = axum(method, path);
        const response = await app.request(path, { method });
        const got = response.status === 404 || response.status === 405 ? String(response.status) : await response.text();
        if (got !== wanted) wrong.push(`${method} ${path}: ${got}, not ${wanted}`);
      }
    }
    expect(probes.size).toBeGreaterThan(500);
    expect(wrong).toEqual([]);
  });

  // Not a Rust test: the request-signal layer over `/api/v1/erp/*` adds no route, so a path no route serves
  // falls through to the not-found answer, as axum's fallback did.
  test("an unknown erp path is not found", async () => {
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) }));
    for (const path of ["/api/v1/erp/nothing/here/at/all", "/api/v1/erp", "/api/v1/erp/admin/unknown/deeper"]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(OmzError.notFound("route").body());
    }
  });

  // Not a Rust test: an ERP error answers as `IntoResponse for ErpError` did, through the module's router.
  test("anonymous callers are unauthorized", async () => {
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const app = moduleApp(state);
    const response = await app.request("/api/v1/erp/bills");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(OmzError.unauthorized().body());
  });
});
