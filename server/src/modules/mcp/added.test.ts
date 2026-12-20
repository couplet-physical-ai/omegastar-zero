//! The MCP catalog of every built-in module against v0.2.5's tools/list (tests/parity/golden/mcp-tools.json).
//! It differs only by the named additions of tests/parity/golden/added-0.3.0.json#mcp_tools, which the parity
//! checker accepts: the added tools, each right after the tool it names, and the added input properties
//! of v0.2.5 tools. A new or changed tool must be named there (or the change undone), so the list cannot drift.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { mergeOpenApi, newOpenApi, type OpenApi, VERSION } from "../../core/index.ts";
import { releaseSpecs } from "../../core/openapi-testing.ts";
import { Cache, refresh } from "./server.ts";

type Json = Record<string, unknown>;

const GOLDEN = new URL("../../../../tests/parity/golden/", import.meta.url);

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, GOLDEN), "utf8")) as T;
}

interface AddedTools {
  tools: { name: string; after: string | null }[];
  properties: Record<string, string[]>;
}

const v025 = golden<{ served_order: string[]; http: { tools: Json[] } }>("mcp-tools.json");
const added = golden<{ mcp_tools: AddedTools }>("added-0.3.0.json").mcp_tools;

/// The tools/list the parity server serves: every built-in module enabled. It adds what the golden server held
/// at run time and no module declares, taken from the golden API description: the config API `parity-sample`
/// and the service module `hello`. A module added in a checkout is not part of the release and is left out.
async function servedTools(): Promise<{ tools: Json[]; runtimePaths: string[] }> {
  const { all } = await import("../../server/modules.ts");
  const doc = newOpenApi("Omegastar Zero", VERSION);
  for (const spec of releaseSpecs(all())) mergeOpenApi(doc, spec.openapi());
  const full = golden<OpenApi>("openapi.json");
  const builtIn = golden<OpenApi>("openapi-static.json");
  const paths = Object.entries(full.paths).filter(([path]) => !(path in builtIn.paths));
  const schemas = Object.entries(full.components?.schemas ?? {}).filter(([name]) => !(name in (builtIn.components?.schemas ?? {})));
  mergeOpenApi(doc, { ...newOpenApi("", ""), paths: Object.fromEntries(paths), components: { schemas: Object.fromEntries(schemas) } });
  return { tools: JSON.parse(refresh(new Cache(), doc).toolsText) as Json[], runtimePaths: paths.map(([path]) => path) };
}

const { tools, runtimePaths } = await servedTools();
const names = tools.map((tool) => String(tool.name));

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/// Pointers of the members `served` has and `old` lacks (`added`), and of every other difference (`other`).
function diff(old: unknown, served: unknown, at: string, found: { added: string[]; other: string[] }): void {
  if (isObject(old) && isObject(served)) {
    for (const [key, value] of Object.entries(served)) {
      const here = `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if (Object.hasOwn(old, key)) diff(old[key], value, here, found);
      else found.added.push(here);
    }
    for (const key of Object.keys(old)) if (!Object.hasOwn(served, key)) found.other.push(`${at}/${key}`);
    return;
  }
  if (Array.isArray(old) && Array.isArray(served) && old.length === served.length) {
    old.forEach((value, i) => diff(value, served[i], `${at}/${i}`, found));
    return;
  }
  if (!Bun.deepEquals(old, served, true)) found.other.push(at);
}

describe("tools/list against v0.2.5 and added-0.3.0.json#mcp_tools", () => {
  test("the golden server's run-time APIs are the config API and the service module only", () => {
    expect(runtimePaths).toEqual([
      "/api/v1/hello/greetings",
      "/api/v1/x/parity-sample",
      "/api/v1/x/parity-sample/_batch",
      "/api/v1/x/parity-sample/_query",
      "/api/v1/x/parity-sample/{id}",
    ]);
  });

  test("v0.2.5's tools keep their order, and the added ones are exactly the named, each after the named tool", () => {
    expect(names.filter((name) => v025.served_order.includes(name))).toEqual(v025.served_order);
    const extra = names.flatMap((name, i) => (v025.served_order.includes(name) ? [] : [{ name, after: i === 0 ? null : (names[i - 1] ?? null) }]));
    expect(extra).toEqual(added.tools);
    expect(names).toHaveLength(v025.served_order.length + added.tools.length);
  });

  test("v0.2.5's tools are byte for byte the same but for the named input properties", () => {
    const properties: Record<string, string[]> = {};
    const other: string[] = [];
    for (const old of v025.http.tools) {
      const served = tools.find((tool) => tool.name === old.name);
      const found = { added: [] as string[], other: [] as string[] };
      diff(old, served, "", found);
      if (found.added.length > 0) properties[String(old.name)] = found.added;
      other.push(...found.other.map((at) => `${String(old.name)}${at}`));
    }
    expect(other).toEqual([]);
    expect(properties).toEqual(added.properties);
  });
});

describe("hand-written commands in the named additions", () => {
  test("a built-in command keeps its entry even when an operation generates the same words", async () => {
    const { addedCommands } = await import("./added-golden.ts");
    const doc = newOpenApi("t", "1");
    doc.paths["/api/setup/retry"] = { post: { operationId: "setup.retry", summary: "Retry", responses: { "200": { description: "ok" } } } };
    const builtin = { command: "setup retry", after: "setup status", builtin: true, reason: "hand-written", ref: "x" };
    const generatedOnly = { command: "setup retry", reason: "generated", ref: "y" };
    expect(addedCommands(doc, [], () => false, [builtin], {})).toEqual([builtin]);
    expect(addedCommands(doc, [], () => false, [generatedOnly], {})).toEqual([]);
  });
});
