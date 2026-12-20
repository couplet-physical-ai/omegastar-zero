// The named MCP additions of golden/added-0.3.0.json#mcp_tools: only exactly those tools (by name and served
// position) and input properties (at their pointer on their tool) are accepted on top of v0.2.5. Everything
// else that differs from a v0.2.5 tool must fail the check.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ADDED_FILE } from "./lib/added.ts";
import { asObject, type Json, type JsonObject } from "./lib/json.ts";
import { addedTools, compareMcp, goldenCapture, mcpSection, withAdditions, type AddedTools, type GoldenMcp, type McpCapture } from "./lib/mcp.ts";

const HERE = import.meta.dir;
const FIXTURES = join(HERE, "fixtures");
const BUN = process.execPath;
const fixture = JSON.parse(readFileSync(join(FIXTURES, "mcp-golden.json"), "utf8"));
const golden = goldenCapture(fixture, "http") as GoldenMcp;

/** The fixture's additions: drive_list first after whoami, people_note last, and people_delete.receiver. */
const ADDED: AddedTools = {
  tools: [
    { name: "drive_list", after: "whoami" },
    { name: "people_note", after: "people_delete" },
  ],
  properties: { people_delete: ["/inputSchema/properties/receiver"] },
};

function tool(name: string): JsonObject {
  return structuredClone(golden.tools.find((t) => t.name === name) as JsonObject);
}

function newTool(name: string): JsonObject {
  return { name, description: `${name}\n\nGET /api/v1/${name}`, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } };
}

function props(t: JsonObject): JsonObject {
  return asObject(asObject(t.inputSchema).properties);
}

/** What a server with exactly the fixture's additions serves. */
function served(): JsonObject[] {
  const del = tool("people_delete");
  props(del).receiver = { type: "string", description: "Who receives their files." };
  return [tool("whoami"), newTool("drive_list"), tool("people_get"), del, newTool("people_note")];
}

/** `null`: compare with v0.2.5 alone. */
function check(tools: JsonObject[], added: AddedTools | null = ADDED): string[] {
  const actual: McpCapture = { transport: "http", initialize: structuredClone(golden.initialize), tools, pages: 1 };
  const s = mcpSection("t");
  compareMcp(golden, actual, { versions: [], ...(added !== null ? { added } : {}) }, s);
  return s.findings.map((f) => `${f.severity} ${f.group.join("/")} ${f.field}${f.message !== undefined ? ` ${f.message}` : ""}`);
}

function swap(list: JsonObject[], a: number, b: number): JsonObject[] {
  const out = [...list];
  [out[a], out[b]] = [out[b] as JsonObject, out[a] as JsonObject];
  return out;
}

describe("named additions accepted", () => {
  test("exactly the named tools at their places and the named property: no findings", () => {
    expect(check(served())).toEqual([]);
    const s = mcpSection("t");
    compareMcp(golden, { transport: "http", initialize: golden.initialize, tools: served(), pages: 1 }, { versions: [], added: ADDED }, s);
    expect(s.stats["named additions"]).toBe("2 tools, 1 input properties");
  });

  test("without the named list the same server fails on every addition", () => {
    expect(check(served(), null)).toEqual([
      "error tools/drive_list tool only in actual",
      "error tools/people_note tool only in actual",
      "error tools/people_delete inputSchema/properties/receiver",
    ]);
  });

  test("the expected list: each addition right after the tool it names", () => {
    expect(withAdditions(["whoami", "people_get", "people_delete"], ADDED)).toEqual({ order: ["whoami", "drive_list", "people_get", "people_delete", "people_note"], problems: [] });
    const chained: AddedTools = { tools: [{ name: "a", after: null }, { name: "b", after: "a" }], properties: {} };
    expect(withAdditions(["x"], chained).order).toEqual(["a", "b", "x"]);
  });
});

describe("negative: each of these fails the check", () => {
  test("a v0.2.5 tool removed", () => {
    expect(check(served().filter((t) => t.name !== "people_get"))).toEqual(["error tools/people_get tool only in golden"]);
  });

  test("a v0.2.5 tool renamed", () => {
    const list = served();
    (list[2] as JsonObject).name = "people_fetch";
    expect(check(list)).toEqual(["error tools/people_get tool only in golden", "error tools/people_fetch tool only in actual"]);
  });

  test("v0.2.5 tools reordered", () => {
    // people_get and people_delete swap places, so people_note does not follow people_delete either.
    expect(check(swap(served(), 2, 3))).toEqual([
      "error tools order tools/list order differs from position 1: golden people_get, people_delete …, actual people_delete, people_get …",
      "error tools/people_note position named addition served after people_get, named after people_delete",
    ]);
  });

  test("a v0.2.5 tool's description changed", () => {
    const list = served();
    (list[2] as JsonObject).description = "Get one person\n\nGET /api/v1/people/{id}";
    expect(check(list)).toEqual(["error tools/people_get description"]);
  });

  test("a v0.2.5 tool's input schema changed: type, format, required, a property removed", () => {
    const list = served();
    const get = list[2] as JsonObject;
    props(get).id = { type: "string" };
    expect(check(list)).toEqual(["error tools/people_get inputSchema/properties/id/format"]);
    const del = list[3] as JsonObject;
    asObject(del.inputSchema).required = ["id", "receiver"];
    expect(check(list).map((f) => f.split(" ").slice(0, 3).join(" "))).toEqual(["error tools/people_delete inputSchema/required", "error tools/people_get inputSchema/properties/id/format"]);
    const removed = served();
    delete props(removed[3] as JsonObject).id;
    expect(check(removed).map((f) => f.split(" ").slice(0, 3).join(" "))).toEqual(["error tools/people_delete inputSchema/properties/id"]);
  });

  test("a v0.2.5 tool's annotations changed", () => {
    const list = served();
    (list[3] as JsonObject).annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
    expect(check(list)).toEqual(["error tools/people_delete annotations.idempotentHint"]);
  });

  test("an unnamed extra tool", () => {
    expect(check([...served(), newTool("people_zap")])).toEqual(["error tools/people_zap tool only in actual"]);
  });

  test("an unnamed extra input property, on a v0.2.5 tool and beside a named one", () => {
    const list = served();
    props(list[2] as JsonObject).verbose = { type: "boolean" };
    expect(check(list)).toEqual(["error tools/people_get inputSchema/properties/verbose"]);
    const beside = served();
    props(beside[3] as JsonObject).cascade = { type: "boolean" };
    expect(check(beside)).toEqual(["error tools/people_delete inputSchema/properties/cascade"]);
  });

  test("a named property at another depth of its tool", () => {
    const list = served();
    const del = list[3] as JsonObject;
    const receiver = props(del).receiver;
    delete props(del).receiver;
    props(del).id = { type: "string", properties: { receiver } } as JsonObject;
    expect(check(list).toSorted()).toEqual(
      ["error tools/people_delete inputSchema/properties/id/properties", "error tools/people_delete inputSchema/properties/receiver named added property not served"].toSorted(),
    );
  });

  test("a named tool at the wrong position", () => {
    // drive_list after people_get instead of after whoami.
    expect(check(swap(served(), 1, 2))).toEqual(["error tools/drive_list position named addition served after people_get, named after whoami"]);
    // people_note first.
    const list = served();
    const moved = [list[4] as JsonObject, ...list.slice(0, 4)];
    expect(check(moved)).toEqual(["error tools/people_note position named addition served after (the start), named after people_delete"]);
  });

  test("a named property on the wrong tool", () => {
    const list = served();
    const receiver = props(list[3] as JsonObject).receiver as Json;
    delete props(list[3] as JsonObject).receiver;
    props(list[2] as JsonObject).receiver = receiver;
    expect(check(list)).toEqual(["error tools/people_delete inputSchema/properties/receiver named added property not served", "error tools/people_get inputSchema/properties/receiver"]);
  });

  test("a named tool or property the server does not serve", () => {
    expect(check(served().filter((t) => t.name !== "drive_list"))).toEqual(["error tools/drive_list tool named addition not served"]);
    const list = served();
    delete props(list[3] as JsonObject).receiver;
    expect(check(list)).toEqual(["error tools/people_delete inputSchema/properties/receiver named added property not served"]);
  });

  test("a named list that names a v0.2.5 tool, an unknown place or a tool v0.2.5 lacks", () => {
    const bad: AddedTools = {
      tools: [
        { name: "people_get", after: "whoami" },
        { name: "x_new", after: "nowhere" },
        { name: "drive_list", after: "whoami" },
        { name: "drive_list", after: "whoami" },
      ],
      properties: { drive_list: ["/inputSchema/properties/x"] },
    };
    expect(withAdditions(["whoami", "people_get", "people_delete"], bad).problems).toEqual([
      "people_get: a v0.2.5 tool",
      "x_new: after nowhere, which is no tool listed before it",
      "drive_list: listed twice",
      "properties of drive_list: not a v0.2.5 tool",
    ]);
    expect(check(served(), bad).filter((f) => f.startsWith("error tools added"))).toHaveLength(4);
  });

  test("the file's shape is checked", () => {
    expect(addedTools({ openapi: {} }, "f")).toBeUndefined();
    expect(addedTools({ mcp_tools: { tools: [], properties: {} } }, "f")).toEqual({ tools: [], properties: {} });
    const parts: Json[] = [
      { tools: [{ name: "a" }], properties: {} },
      { tools: [{ name: "a", after: null, why: "x" }], properties: {} },
      { tools: [], properties: { a: ["/properties/x"] } },
      { tools: [], properties: { a: ["/inputSchema/required"] } },
      { tools: [], properties: { a: [] } },
      { tools: [] },
    ];
    for (const part of parts) {
      expect(() => addedTools({ mcp_tools: part }, "f")).toThrow("f mcp_tools:");
    }
  });
});

describe("golden/added-0.3.0.json#mcp_tools", () => {
  const real = goldenCapture(JSON.parse(readFileSync(join(HERE, "golden", "mcp-tools.json"), "utf8")), "http") as GoldenMcp;
  const added = addedTools(JSON.parse(readFileSync(join(HERE, "golden", ADDED_FILE), "utf8")), ADDED_FILE) as AddedTools;

  test("names one tool per named OpenAPI operation, placed against v0.2.5's 458", () => {
    // An operation's tool is its operationId with dots as underscores, so the openapi key decides the tool names.
    const named = JSON.parse(readFileSync(join(HERE, "golden", ADDED_FILE), "utf8")) as { openapi: { modules: Record<string, { paths?: { operations: Record<string, string> }[] }> } };
    const operations = Object.values(named.openapi.modules).flatMap((m) => (m.paths ?? []).flatMap((p) => Object.values(p.operations)));
    expect(added.tools.map((t) => t.name).toSorted()).toEqual(operations.map((id) => id.replaceAll(".", "_")).toSorted());
    expect(new Set(added.tools.map((t) => t.name)).size).toBe(added.tools.length);
    const { order, problems } = withAdditions(real.servedOrder ?? [], added);
    expect(problems).toEqual([]);
    expect(order).toHaveLength((real.servedOrder ?? []).length + added.tools.length);
    // Listed in served order: each `after` is the tool just before it in the full list.
    for (const t of added.tools) expect(order[order.indexOf(t.name) - 1] ?? null).toBe(t.after);
  });

  test("names 6 input properties, each new to its v0.2.5 tool under an object it already has", () => {
    expect(Object.entries(added.properties).flatMap(([name, pointers]) => pointers.map((p) => `${name}${p}`))).toEqual([
      "people_delete/inputSchema/properties/receiver",
      "platform_plugins_version_add/inputSchema/properties/body/properties/manifest/oneOf/0/properties/contributes/properties/spaces/items/properties/group",
      "services_install/inputSchema/properties/body/properties/manifest/oneOf/0/properties/contributes/properties/spaces/items/properties/group",
      "services_update/inputSchema/properties/body/properties/manifest/oneOf/0/properties/contributes/properties/spaces/items/properties/group",
      "tasks_create/inputSchema/properties/body/properties/assignee_ids",
      "tasks_update/inputSchema/properties/body/properties/assignee_ids",
    ]);
    for (const [name, pointers] of Object.entries(added.properties)) {
      const t = real.tools.find((x) => x.name === name) as JsonObject;
      for (const p of pointers) {
        const tokens = p.split("/").slice(1);
        let at: unknown = t;
        for (const token of tokens.slice(0, -1)) at = (at as Record<string, unknown>)[token];
        expect(at !== null && typeof at === "object", `${name}${p}: its parent is in v0.2.5's schema`).toBe(true);
        expect(Object.hasOwn(at as object, tokens.at(-1) as string), `${name}${p}: v0.2.5 had it`).toBe(false);
      }
    }
  });
});

describe("check.ts reads the named additions from the golden directory", () => {
  let dir = "";
  const fake = `'${BUN}' '${join(FIXTURES, "fake-mcp.ts")}'`;
  const run = (args: string[]) => {
    const r = spawnSync(BUN, [join(HERE, "check.ts"), "--golden", dir, ...args, "--json"], { encoding: "utf8", timeout: 60000, env: { ...process.env, NO_COLOR: "1", OMZ_API_KEY: "" } });
    return { code: r.status, report: r.stdout.trim() === "" ? undefined : JSON.parse(r.stdout), stderr: r.stderr };
  };
  const named = (tools: AddedTools["tools"], properties: AddedTools["properties"]) =>
    writeFileSync(join(dir, ADDED_FILE), JSON.stringify({ openapi: { untouched: true }, mcp_tools: { tools, properties } }));

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omz-parity-added-"));
    cpSync(join(FIXTURES, "mcp-golden.json"), join(dir, "mcp-tools.json"));
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the additions as named: exit 0; one named property missing from the list: exit 1", () => {
    named([{ name: "people_export", after: "people_delete" }], { people_delete: ["/inputSchema/properties/receiver"] });
    const ok = run(["--mcp", `FAKE_MCP_VARIANT=added ${fake}`, "--no-mcp-frames"]);
    expect(ok.stderr).toBe("");
    expect(ok.code).toBe(0);
    expect(ok.report.sections[0].stats["named additions"]).toBe("1 tools, 1 input properties");
    named([{ name: "people_export", after: "people_delete" }], {});
    const extra = run(["--mcp", `FAKE_MCP_VARIANT=added ${fake}`, "--no-mcp-frames"]);
    expect(extra.code).toBe(1);
    expect(extra.report.sections[0].findings.map((f: { group: string[]; field: string }) => `${f.group.join("/")} ${f.field}`)).toEqual(["tools/people_delete inputSchema/properties/receiver"]);
  });

  test("a v0.2.5 server against the same names fails: the additions are required, not optional", () => {
    named([{ name: "people_export", after: "people_delete" }], { people_delete: ["/inputSchema/properties/receiver"] });
    const r = run(["--mcp", fake, "--no-mcp-frames"]);
    expect(r.code).toBe(1);
    expect(r.report.sections[0].findings.map((f: { field: string; message?: string }) => `${f.field} ${f.message}`)).toEqual([
      "tool named addition not served",
      "inputSchema/properties/receiver named added property not served",
    ]);
  });

  test("a malformed file is a usage error", () => {
    writeFileSync(join(dir, ADDED_FILE), JSON.stringify({ mcp_tools: { tools: [{ name: "x" }], properties: {} } }));
    const r = run(["--mcp", fake, "--no-mcp-frames"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("mcp_tools:");
  });
});
