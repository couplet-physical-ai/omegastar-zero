import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Actor, newId, VERSION } from "../../core/index.ts";
import { ADDED_SINCE_V025, withoutAdditions } from "../../core/openapi-testing.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { openapi, spec } from "./index.ts";

/// Loose JSON for indexing into the document.
type Json = any;

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

test("every_management_operation_is_described", () => {
  const doc: Json = JSON.parse(JSON.stringify(openapi()));
  const ids: string[] = [];
  for (const item of Object.values(doc.paths as Record<string, Json>)) {
    for (const op of Object.values(item as Record<string, Json>)) {
      ids.push(op.operationId);
      expect(typeof op.summary === "string" && op.summary !== "", JSON.stringify(op)).toBe(true);
      expect(op.tags).toEqual(["platform"]);
    }
  }
  ids.sort(byteOrder);
  const want = [
    "platform.apis.create",
    "platform.apis.delete",
    "platform.apis.get",
    "platform.apis.list",
    "platform.apis.openapi",
    "platform.apis.revisions",
    "platform.apis.types",
    "platform.apis.update",
    "platform.apis.validate",
    "platform.layout.base",
    "platform.layout.base_set",
    "platform.layout.inputs",
    "platform.layout.mine",
    "platform.layout.mine_set",
    "platform.layout.overlay",
    "platform.layout.overlay_delete",
    "platform.layout.overlay_put",
    "platform.layout.overlays",
    "platform.layout.resolved",
    "platform.plugins.delete",
    "platform.plugins.get",
    "platform.plugins.list",
    "platform.plugins.put",
    "platform.plugins.update",
    "platform.plugins.version_add",
    "platform.plugins.version_delete",
    "platform.settings.get",
    "platform.settings.list",
    "platform.settings.reset",
    "platform.settings.set",
  ];
  expect(ids).toEqual(want);
  const schemas = doc.components.schemas;
  for (const name of ["ApiSpec", "Layout", "LayoutNode", "LayoutOp", "Overlay", "PluginSummary", "PluginInput", "Setting"]) {
    const schema = schemas[name];
    expect(typeof schema === "object" && schema !== null && !Array.isArray(schema), name).toBe(true);
  }
  const node = JSON.stringify(schemas.LayoutNode);
  expect(node.includes("#/components/schemas/LayoutNode"), node).toBe(false);
  const upload = doc.paths["/api/v1/platform/plugins/{id}/versions"].post.requestBody.content;
  expect(upload["multipart/form-data"].schema.$ref).toBe("#/components/schemas/BundleUpload");
  expect(schemas.BundleUpload.properties.bundle.format).toBe("binary");
  expect(typeof upload["application/json"] === "object" && upload["application/json"] !== null).toBe(true);
});

// v0.3.0 adds `ContributedSpace.group` (`ADDED_SINCE_V025`); without exactly that, the document is the golden one.
test("the document is the golden one with the running version", () => {
  const golden = readFileSync(new URL("../../../../tests/parity/golden/openapi-platform.json", import.meta.url), "utf8");
  const doc: Json = openapi();
  expect(doc.info.version).toBe(VERSION);
  doc.info.version = "<version>";
  expect(ADDED_SINCE_V025.platform).toEqual({ properties: { ContributedSpace: ["group"] } });
  expect(doc.components.schemas.ContributedSpace.properties.group.type).toEqual(["boolean", "null"]);
  expect(doc.components.schemas.ContributedSpace.required).toEqual(["id", "name", "home"]);
  expect(JSON.stringify(withoutAdditions(doc, "platform"))).toBe(JSON.stringify(JSON.parse(golden)));
  // Each call hands out a fresh copy.
  doc.info.title = "changed";
  expect((openapi() as Json).info.title).toBe("omz-platform");
});

test("every operation has a route and every platform route has an operation", () => {
  const app = spec().routes(testState([spec()]));
  const routes = new Set<string>();
  for (const r of app.routes) {
    expect(r.method, r.path).not.toBe("ALL");
    routes.add(`${r.method} ${r.path.replace(/:([a-z_]+)(\{[^}]*\})?/g, "{$1}")}`);
  }
  const operations = new Set<string>();
  for (const [path, item] of Object.entries(openapi().paths as Record<string, Json>)) {
    for (const method of Object.keys(item)) operations.add(`${method.toUpperCase()} ${path}`);
  }
  for (const op of operations) expect(routes.has(op), op).toBe(true);
  for (const route of routes) {
    if (route.split(" ")[1]?.startsWith("/api/v1/platform")) expect(operations.has(route), route).toBe(true);
  }
  // The routes the document leaves out: the generated config API routes and the plugin files.
  const rest = [...routes].filter((r) => !operations.has(r)).toSorted(byteOrder);
  expect(rest).toEqual([
    "DELETE /api/v1/x/{slug}/{id}",
    "GET /api/v1/x/{slug}",
    "GET /api/v1/x/{slug}/{id}",
    "GET /plugins/{id}/{path}",
    "PATCH /api/v1/x/{slug}/{id}",
    "POST /api/v1/x/{slug}",
    "POST /api/v1/x/{slug}/_batch",
    "POST /api/v1/x/{slug}/_query",
  ]);
});

test("a known path answers 405 with its methods for any other method", async () => {
  // The server's composition (as `moduleApp` runs it), as axum's `MethodRouter` answered.
  const app = moduleApp(testState([spec()]), [spec()]);
  const cases: [string, string, string][] = [
    ["PATCH", "/api/v1/platform/apis", "GET,HEAD,POST"],
    ["GET", "/api/v1/platform/apis/_validate", "POST"],
    ["POST", "/api/v1/platform/apis/parts", "GET,HEAD,PUT,DELETE"],
    ["GET", "/api/v1/x/parts/_query", "POST"],
    ["PUT", "/api/v1/x/parts/_batch", "POST"],
    ["POST", "/api/v1/x/parts/some", "GET,HEAD,PATCH,DELETE"],
    ["GET", "/api/v1/platform/plugins/p/versions", "POST"],
    ["POST", "/api/v1/platform/plugins/p", "GET,HEAD,PUT,PATCH,DELETE"],
    ["POST", "/plugins/p/a/b.js", "GET,HEAD"],
    ["POST", "/api/v1/platform/settings/k", "GET,HEAD,PUT,DELETE"],
  ];
  for (const [method, path, allow] of cases) {
    const response = await app.request(path, { method });
    expect([response.status, response.headers.get("allow"), await response.text()], `${method} ${path}`).toEqual([
      405,
      allow,
      "",
    ]);
  }
  // `{*path}` needs at least one character.
  expect((await app.request("/plugins/p/", { method: "POST" })).status).toBe(404);
  expect((await app.request("/plugins/p/", { method: "GET" })).status).toBe(404);
  expect((await app.request("/plugins/p", { method: "GET" })).status).toBe(404);
});

test("static segments beat parameters and the catch-all takes the rest of the path", async () => {
  // No database is attached: a request of an admin that reaches a platform handler answers 503 `not_ready`
  // (`state.db()?`), one that no route matches 404. So the status tells which route answered.
  const admin = Actor.user({ id: newId(), email: "a@example.com", roles: ["admin"] });
  const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(admin) }), [spec()]);
  const reached = async (method: string, path: string, body?: string): Promise<number> => {
    const init: RequestInit = body === undefined ? { method } : { method, body, headers: { "content-type": "application/json" } };
    return (await app.request(path, init)).status;
  };
  // `/plugins/{id}/{*path}`: any depth below the plugin, HEAD as GET.
  for (const path of ["/plugins/p/a", "/plugins/p/a/b/c.js", "/plugins/p/a%2Fb", "/plugins/p/a/"]) {
    expect(await reached("GET", path), path).toBe(503);
    expect(await reached("HEAD", path), path).toBe(503);
  }
  // The static `_validate` and `_query` routes win over `{slug}` and `{id}`, whatever the registration order.
  expect(await reached("GET", "/api/v1/platform/apis/_validate")).toBe(405);
  expect(await reached("GET", "/api/v1/x/parts/_batch")).toBe(405);
  expect(await reached("GET", "/api/v1/x/parts/_batches")).not.toBe(405);
  expect(await reached("GET", "/api/v1/platform/layout/resolved")).toBe(503);
  expect(await reached("GET", "/api/v1/platform/layout/overlays/resolved")).toBe(503);
  // Unknown paths below known ones.
  expect(await reached("GET", "/api/v1/platform/layout/resolved/x")).toBe(404);
  expect(await reached("GET", "/api/v1/platform/plugins/p/versions/1/x")).toBe(404);
});
