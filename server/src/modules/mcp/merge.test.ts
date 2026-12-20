//! The merged description is built once and shared until a part of it changes.
//! The MCP catalog follows it without hashing the document again.

import { describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";

import { Hono } from "hono";

import {
  AppState,
  Config,
  emptyOpenApi,
  type ModuleSpec,
  type OmzEnv,
  type OpenApi,
  setupAuthenticator,
} from "../../core/index.ts";

if (!existsSync(new URL("../platform/index.ts", import.meta.url))) {
  mock.module("../platform/index.ts", () => ({
    dynamicOpenapi: () => Promise.reject(new Error("the platform module is not built")),
  }));
}
if (!existsSync(new URL("../services/index.ts", import.meta.url))) {
  mock.module("../services/index.ts", () => ({ openapi: () => Promise.resolve(emptyOpenApi()) }));
}

const { describe: described, openapi } = await import("./merge.ts");
const services = await import("../services/index.ts");
const { Cache, Mcp } = await import("./server.ts");

/// A module with one GET operation whose fragment counts how often it is asked for.
function counted(id: string, enabled: boolean): { spec: ModuleSpec; calls: () => number } {
  let calls = 0;
  const doc = (): OpenApi => {
    calls += 1;
    return {
      openapi: "3.1.0",
      info: { title: "", version: "" },
      paths: { [`/api/v1/${id}/items`]: { get: { operationId: `${id}.list`, responses: { "200": { description: "ok" } } } } },
    };
  };
  const spec: ModuleSpec = {
    id,
    name: id,
    defaultEnabled: enabled,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: doc,
  };
  return { spec, calls: () => calls };
}

/// A services document with one GET operation that counts how often its `paths` are read.
/// Serializing the document reads them, and so does merging it into the description.
function servicesDocument(path: string): { doc: OpenApi; reads: () => number } {
  let reads = 0;
  const items = { [path]: { get: { operationId: "svc.list", responses: { "200": { description: "ok" } } } } };
  const doc = { openapi: "3.1.0", info: { title: "", version: "" } } as OpenApi;
  Object.defineProperty(doc, "paths", {
    enumerable: true,
    get: () => {
      reads += 1;
      return items;
    },
  });
  return { doc, reads: () => reads };
}

function paths(text: string): string[] {
  return Object.keys((JSON.parse(text) as { paths: Record<string, unknown> }).paths);
}

describe("merged description", () => {
  test("it is built once and reused until a module is switched", async () => {
    const a = counted("a", true);
    const b = counted("b", false);
    const state = new AppState(Config.default(), [a.spec, b.spec], setupAuthenticator);
    const first = await described(state);
    expect(await described(state)).toBe(first);
    expect([a.calls(), b.calls()]).toEqual([1, 0]);
    expect(paths(first.text)).toEqual(["/api/v1/a/items"]);

    state.module("b")?.setStateInMemory("enabled");
    const both = await described(state);
    expect(both).not.toBe(first);
    expect(paths(both.text)).toEqual(["/api/v1/a/items", "/api/v1/b/items"]);

    state.module("b")?.setStateInMemory("disabled");
    const again = await described(state);
    expect(again.text).toBe(first.text);
    expect(await described(state)).toBe(again);
  });

  test("an unchanged services document is serialized once, a new one again", async () => {
    const first = servicesDocument("/api/v1/svc/items");
    const spy = spyOn(services, "openapi").mockImplementation(() => Promise.resolve(first.doc));
    try {
      const state = new AppState(Config.default(), [counted("a", true).spec], setupAuthenticator);
      const built = await described(state);
      const reads = first.reads();
      for (let call = 0; call < 5; call += 1) {
        expect(await described(state)).toBe(built);
      }
      expect(first.reads(), "the document is not read again while it stays the same").toBe(reads);
      expect(paths(built.text)).toEqual(["/api/v1/a/items", "/api/v1/svc/items"]);

      const second = servicesDocument("/api/v1/svc/other");
      spy.mockImplementation(() => Promise.resolve(second.doc));
      const changed = await described(state);
      expect(changed).not.toBe(built);
      expect(paths(changed.text)).toEqual(["/api/v1/a/items", "/api/v1/svc/other"]);
      expect(await described(state)).toBe(changed);
    } finally {
      spy.mockRestore();
    }
  });

  test("openapi answers a copy the caller may change", async () => {
    const state = new AppState(Config.default(), [counted("a", true).spec], setupAuthenticator);
    const doc = await openapi(state);
    doc.paths = {};
    const shared = await described(state);
    expect(paths(shared.text)).toEqual(["/api/v1/a/items"]);
    expect(Object.keys(shared.doc.paths)).toEqual(["/api/v1/a/items"]);
  });

  test("the catalog follows the description and finds tools by name", async () => {
    const a = counted("a", true);
    const b = counted("b", false);
    const state = new AppState(Config.default(), [a.spec, b.spec], setupAuthenticator);
    const mcp = new Mcp(state, new Hono<OmzEnv>(), new Cache());
    const first = await mcp.catalog();
    expect(await mcp.catalog()).toBe(first);
    expect(first.byName.get("a_list")?.path).toBe("/api/v1/a/items");
    expect(first.byName.has("b_list")).toBe(false);

    state.module("b")?.setStateInMemory("enabled");
    const both = await mcp.catalog();
    expect(both).not.toBe(first);
    expect(both.byName.get("b_list")?.path).toBe("/api/v1/b/items");
    expect(both.toolsText).toContain('"name":"b_list"');

    state.module("b")?.setStateInMemory("disabled");
    const back = await mcp.catalog();
    expect(back.toolsText).toBe(first.toolsText);
    expect(back.byName.has("b_list")).toBe(false);
  });
});
