// Named v0.3.0 additions to the MCP frame replies (golden/added-0.3.0.json, key "mcp_frames").
// Each negative test is a reply the check must fail: only the named additions, at their place, pass.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ADDED_FILE, applyNamedAdditions, canonical, compact, diffMessage, insertNamed, isLObject, loadGolden, NAMED_PROPERTIES, NAMED_TOOL, parseLossless, type FramesGolden, type LoadedGolden, type LValue } from "./lib/mcpframes.ts";

const GOLDEN = join(import.meta.dir, "golden");
const FRAMES = join(GOLDEN, "mcp-frames");
const SCRIPTS = ["http--script", "stdio--script", "stdio--script-pin-colons"];
const MODULE_FRAMES = [4, 19, 26];

/** The v0.2.5 record, without accepted.json or the named additions. */
const RAW = JSON.parse(readFileSync(join(FRAMES, "index.json"), "utf8")) as FramesGolden;
const rawLine = (scenario: string, n: number): string => RAW.scenarios.find((s) => s.id === scenario)?.frames.find((f) => f.n === n)?.replies[0] ?? "";

/** The real golden/added-0.3.0.json, all keys (mcp_frames beside the other surfaces' keys). */
const REAL_ADDED = JSON.parse(readFileSync(join(GOLDEN, ADDED_FILE), "utf8")) as Record<string, unknown>;

/** The golden loaded beside a copy of the real added-0.3.0.json that keeps only its mcp_frames key (no mcp_tools). */
let framesOnlyDir = "";
function framesOnly(): LoadedGolden {
  if (framesOnlyDir === "") {
    framesOnlyDir = mkdtempSync(join(tmpdir(), "parity-frames-only-"));
    cpSync(FRAMES, join(framesOnlyDir, "mcp-frames"), { recursive: true });
    cpSync(join(GOLDEN, "mcp-tools.json"), join(framesOnlyDir, "mcp-tools.json"));
    writeFileSync(join(framesOnlyDir, ADDED_FILE), JSON.stringify({ mcp_frames: REAL_ADDED.mcp_frames }));
  }
  return loadGolden(join(framesOnlyDir, "mcp-frames"));
}
afterAll(() => {
  if (framesOnlyDir !== "") rmSync(framesOnlyDir, { recursive: true, force: true });
});

/** The live v0.3.0 server's GET /api/me permissions for the admin (parity state, after Drive announced its own). */
const V031_PERMISSIONS = [
  "setup:read", "setup:write", "setup:admin", "access:read", "access:write", "access:admin", "platform:read", "platform:write", "platform:admin",
  "people:read", "people:write", "people:admin", "connections:read", "connections:write", "connections:admin", "passwords:read", "passwords:write", "passwords:admin",
  "chat:read", "chat:write", "chat:admin", "docs:read", "docs:write", "docs:admin", "erp:read", "erp:write", "erp:admin", "sign:read", "sign:write", "sign:admin",
  "drive:read", "drive:write", "drive:admin", "meet:read", "meet:write", "meet:admin", "tasks:read", "tasks:write", "tasks:admin", "notify:read", "notify:write", "notify:admin",
  "mentions:read", "mentions:write", "mentions:admin", "mcp:read", "mcp:write", "mcp:admin", "services:read", "services:write", "services:admin",
  "proxmox:read", "proxmox:write", "proxmox:admin", "ui:read", "ui:write", "ui:admin", "expenses:read", "expenses:write", "expenses:admin",
  "crm:read", "crm:write", "crm:admin", "audit:read", "audit:write", "audit:admin", "drive:share_public", "erp:approve", "hello:read", "hello:write", "hello:admin", "hello:greet", "notify:send",
  "x.parity-sample:read", "x.parity-sample:write", "x.parity-sample:admin",
];
/** The live v0.3.0 module list: drive at index 10, expenses and crm before the service module hello. */
const V031_MODULES = ["setup", "access", "platform", "people", "connections", "passwords", "chat", "docs", "erp", "sign", "drive", "meet", "tasks", "notify", "mentions", "mcp", "services", "proxmox", "ui", "expenses", "crm", "audit", "hello"];
const DRIVE_ROW = { enabled: true, id: "drive", kind: "built_in", name: "Drive" };
const EXPENSES_ROW = { enabled: true, id: "expenses", kind: "built_in", name: "Expenses" };
const CRM_ROW = { enabled: true, id: "crm", kind: "built_in", name: "CRM" };
const AUDIT_ROW = { enabled: true, id: "audit", kind: "built_in", name: "Audit" };

/** A recorded reply with `array` of its structured content and of its text JSON replaced by `fn` of the v0.2.5 one. */
function answer(line: string, array: string, fn: (list: LValue[]) => LValue[]): LValue {
  const reply = parseLossless(line);
  if (!isLObject(reply) || !isLObject(reply.result) || !isLObject(reply.result.structuredContent) || !Array.isArray(reply.result.content)) throw new Error("not a tool result");
  const sc = reply.result.structuredContent;
  const content = reply.result.content.map((c) => {
    if (!isLObject(c) || typeof c.text !== "string") return c;
    const inner = parseLossless(c.text);
    if (!isLObject(inner) || !Array.isArray(inner[array])) throw new Error("no array in the text");
    return { ...c, text: compact({ ...inner, [array]: fn(inner[array]) }) };
  });
  return { ...reply, result: { ...reply.result, content, structuredContent: { ...sc, [array]: fn(sc[array] as LValue[]) } } };
}

const rows = (list: LValue[]) => new Map(list.map((r) => [isLObject(r) ? String(r.id) : "", r]));
/** The module rows a v0.3.0 server answers: the v0.2.5 rows by id plus drive, expenses and crm, in `order`. */
const moduleAnswer = (scenario: string, n: number, order = V031_MODULES, change: (rows: LValue[]) => LValue[] = (r) => r): LValue =>
  answer(rawLine(scenario, n), "items", (list) => {
    const byId = rows(list);
    byId.set("drive", DRIVE_ROW);
    byId.set("expenses", EXPENSES_ROW);
    byId.set("crm", CRM_ROW);
    byId.set("audit", AUDIT_ROW);
    return change(order.map((id) => byId.get(id) ?? { enabled: true, id, kind: "built_in", name: id }));
  });
const whoamiAnswer = (scenario: string, list: string[]): LValue => answer(rawLine(scenario, 32), "permissions", () => list);

const errors = (golden: string, actual: LValue) => diffMessage(parseLossless(golden), actual).filter((d) => d.severity === "error");
const expected = (loaded: FramesGolden, scenario: string, n: number) => loaded.scenarios.find((s) => s.id === scenario)?.frames.find((f) => f.n === n)?.replies[0] ?? "";

const swap = <T>(list: T[], a: number, b: number): T[] => {
  const out = [...list];
  [out[a], out[b]] = [out[b] as T, out[a] as T];
  return out;
};
const without = <T>(list: T[], x: T): T[] => list.filter((y) => y !== x);
const insertAt = <T>(list: T[], at: number, x: T): T[] => [...list.slice(0, at), x, ...list.slice(at)];

/** A stand-in tool definition: frame 3 compares a named tool by name and position only. */
const tool = (name: string): LValue => ({ name, description: `${name} description`, inputSchema: { type: "object", properties: {} } });
/** A tools/list answer of `scenario` frame 3 with `tools`. */
const toolsAnswer = (scenario: string, tools: LValue[]): LValue => {
  const g = parseLossless(rawLine(scenario, 3)) as { id: LValue; jsonrpc: LValue };
  return { jsonrpc: g.jsonrpc, id: g.id, result: { tools } };
};
const toolIndex = (list: LValue[], name: string) => list.findIndex((t) => isLObject(t) && t.name === name);
/** An expected tools/list element that stands for a tool the mcp_tools key names. */
const isNamedTool = (t: LValue) => isLObject(t) && t[NAMED_TOOL] !== undefined;
/** An expected v0.2.5 element without the pointers of its named added input properties. */
const unmarked = (t: LValue): LValue => (isLObject(t) ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== NAMED_PROPERTIES)) : t);
/** `v` with `value` at the JSON pointer `ptr` (its parent exists): how a served tool gains an input property. */
const withAt = (v: LValue, ptr: string, value: LValue): LValue => {
  const [head, ...rest] = ptr.split("/").slice(1);
  if (head === undefined) return value;
  if (Array.isArray(v)) return v.map((x, i) => (String(i) === head ? withAt(x, `/${rest.join("/")}`.replace(/^\/$/, ""), value) : x));
  if (!isLObject(v)) throw new Error(`no parent for ${ptr}`);
  return { ...v, [head]: rest.length === 0 ? value : withAt(v[head] as LValue, `/${rest.join("/")}`, value) };
};
/** A stand-in definition of an added input property. */
const PROP: LValue = { description: "Added in v0.3.0.", type: "string" };
/** A tool pointer (`/inputSchema/...`) as a pointer into its inputSchema. */
const inSchema = (ptr: string) => ptr.replace(/^\/inputSchema/, "");

describe("named v0.3.0 additions: module rows and whoami (the real golden/added-0.3.0.json)", () => {
  const { golden } = loadGolden(FRAMES);

  test("frames 4, 19 and 26 expect v0.2.5's 19 rows with drive after sign, expenses after ui and crm after expenses; whoami expects the 76 of the live server", () => {
    for (const id of SCRIPTS) {
      for (const n of MODULE_FRAMES) {
        const r = parseLossless(expected(golden, id, n)) as { result: { structuredContent: { items: { id: string }[] }; content: { text: string }[] } };
        expect(r.result.structuredContent.items.map((x) => x.id)).toEqual(V031_MODULES);
        expect((JSON.parse(r.result.content[0]?.text ?? "{}") as { items: { id: string }[] }).items.map((x) => x.id)).toEqual(V031_MODULES);
      }
      const w = parseLossless(expected(golden, id, 32)) as { result: { structuredContent: { permissions: string[] } } };
      expect(w.result.structuredContent.permissions).toEqual(V031_PERMISSIONS);
    }
  });

  test("the v0.3.0 answers match: no difference at all", () => {
    for (const id of SCRIPTS) {
      for (const n of MODULE_FRAMES) expect(diffMessage(parseLossless(expected(golden, id, n)), moduleAnswer(id, n))).toEqual([]);
      expect(diffMessage(parseLossless(expected(golden, id, 32)), whoamiAnswer(id, V031_PERMISSIONS))).toEqual([]);
    }
  });

  test("without the mcp_tools key, frame 3 stays the v0.2.5 tools/list", () => {
    // The real file has mcp_tools; the copy keeps only mcp_frames, whose module rows and whoami stay named.
    const own = framesOnly().golden;
    expect(Object.keys(REAL_ADDED)).toContain("mcp_tools");
    expect(Object.keys(JSON.parse(readFileSync(join(framesOnlyDir, ADDED_FILE), "utf8")) as object)).toEqual(["mcp_frames"]);
    for (const id of SCRIPTS) {
      expect((parseLossless(expected(own, id, 3)) as { result: unknown }).result).toBe("<tools/list>");
      for (const n of [...MODULE_FRAMES, 32]) expect(expected(own, id, n)).toBe(expected(golden, id, n));
    }
  });

  test("with the real merged file, frame 3 expects the v0.2.5 tools/list plus every named tool, each right after its `after`, and the 6 named input properties", () => {
    const { toolsList } = loadGolden(FRAMES);
    const base = (toolsList as { tools: LValue[] }).tools;
    const named = (REAL_ADDED.mcp_tools as { tools: { name: string; after: string | null }[] }).tools;
    const props = (REAL_ADDED.mcp_tools as { properties: Record<string, string[]> }).properties;
    expect(Object.keys(props).toSorted()).toEqual(["people_delete", "platform_plugins_version_add", "services_install", "services_update", "tasks_create", "tasks_update"]);
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named.map((t) => t.name)).size).toBe(named.length);
    const baseNames = base.map((t) => (isLObject(t) ? String(t.name) : ""));
    for (const t of named) expect(baseNames).not.toContain(t.name);
    // The served order, built from the names alone: each v0.2.5 tool, then the chain of named tools that follow it.
    const followers = (after: string | null): string[] => named.filter((t) => t.after === after).flatMap((t) => [t.name, ...followers(t.name)]);
    const order = [...followers(null), ...baseNames.flatMap((n) => [n, ...followers(n)])];
    expect(order).toHaveLength(base.length + named.length);
    for (const id of SCRIPTS) {
      const tools = (parseLossless(expected(golden, id, 3)) as { result: { tools: LValue[] } }).result.tools;
      expect(tools).toHaveLength(base.length + named.length);
      expect(tools.map((t) => (isLObject(t) ? String(t.name) : ""))).toEqual(order);
      // Every v0.2.5 tool is there whole and in its order; every named one is a by-name placeholder from mcp_tools.
      expect(tools.filter((t) => !isNamedTool(t)).map((t) => canonical(unmarked(t)))).toEqual(base.map(canonical));
      expect(tools.filter(isNamedTool).map(canonical)).toEqual(named.map((t) => canonical({ name: t.name, [NAMED_TOOL]: "mcp_tools" })));
      for (const t of named) {
        expect(toolIndex(tools, t.name)).toBe(t.after === null ? 0 : toolIndex(tools, t.after) + 1);
      }
      // The six named input properties ride on their v0.2.5 tools, as the --mcp check reads them.
      const marks = Object.fromEntries(tools.filter((t) => isLObject(t) && t[NAMED_PROPERTIES] !== undefined).map((t) => [String((t as { name: string }).name), (t as Record<string, LValue>)[NAMED_PROPERTIES]]));
      expect(marks).toEqual(props);
      // A v0.3.0 answer in that order, with the named properties, passes; without them, or the v0.2.5 list, fails.
      const byName = new Map(base.map((t) => [isLObject(t) ? String(t.name) : "", t]));
      const grafted = (t: LValue): LValue => (props[String((t as { name: string }).name)] ?? []).reduce((x, ptr) => withAt(x, ptr, PROP), t);
      expect(diffMessage(parseLossless(expected(golden, id, 3)), toolsAnswer(id, order.map((n) => grafted(byName.get(n) ?? tool(n)))))).toEqual([]);
      expect(errors(expected(golden, id, 3), toolsAnswer(id, order.map((n) => byName.get(n) ?? tool(n)))).length).toBe(6);
      expect(errors(expected(golden, id, 3), toolsAnswer(id, base)).length).toBeGreaterThan(0);
    }
  });

  const id = "http--script";
  const v025 = (n: number) => rows((parseLossless(rawLine(id, n)) as { result: { structuredContent: { items: LValue[] } } }).result.structuredContent.items);
  const moduleCases: [string, LValue][] = [
    ["the v0.2.5 answer (named additions missing)", parseLossless(rawLine(id, 4))],
    ["a v0.2.5 row removed (meet)", moduleAnswer(id, 4, without(V031_MODULES, "meet"))],
    ["a v0.2.5 row renamed (id meet → meetings)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "meet" ? { ...x, id: "meetings" } : x)))],
    ["a v0.2.5 row renamed (name Meetings → Meet)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "meet" ? { ...x, name: "Meet" } : x)))],
    ["v0.2.5 rows reordered (tasks and notify)", moduleAnswer(id, 4, swap(V031_MODULES, 12, 13))],
    ["a v0.2.5 row changed (chat disabled)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "chat" ? { ...x, enabled: false } : x)))],
    ["an addition changes an existing row (sign gains a member)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "sign" ? { ...x, group: "files" } : x)))],
    ["an unnamed extra module", moduleAnswer(id, 4, insertAt(V031_MODULES, 20, "inventory"))],
    ["a named addition at the wrong position (drive at the end of the built-in rows)", moduleAnswer(id, 4, insertAt(without(V031_MODULES, "drive"), 20, "drive"))],
    ["a named addition at the wrong position (crm before expenses)", moduleAnswer(id, 4, swap(V031_MODULES, 19, 20))],
    ["a named addition missing (crm)", moduleAnswer(id, 4, without(V031_MODULES, "crm"))],
    ["a named addition at the wrong position (expenses after hello)", moduleAnswer(id, 4, [...without(V031_MODULES, "expenses"), "expenses"])],
    ["a named addition missing (expenses)", moduleAnswer(id, 4, without(V031_MODULES, "expenses"))],
    ["a named addition with another shape (drive disabled)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "drive" ? { ...x, enabled: false } : x)))],
    ["a named addition with another shape (an extra member)", moduleAnswer(id, 4, V031_MODULES, (r) => r.map((x) => (isLObject(x) && x.id === "expenses" ? { ...x, group: "money" } : x)))],
    ["a named addition twice", moduleAnswer(id, 4, insertAt(V031_MODULES, 11, "drive"))],
  ];
  for (const [what, actual] of moduleCases) {
    test(`module rows FAIL: ${what}`, () => {
      expect(v025(4).size).toBe(19);
      for (const n of MODULE_FRAMES) expect(errors(expected(golden, id, n), n === 4 ? actual : retarget(actual, n)).length).toBeGreaterThan(0);
    });
  }

  const p = V031_PERMISSIONS;
  const permissionCases: [string, string[]][] = [
    ["the v0.2.5 answer with the v0.3.0 config API permissions (named additions missing)", p.filter((x) => !x.startsWith("drive:") && !x.startsWith("expenses:") && !x.startsWith("crm:"))],
    ["drive:share_public missing (the 72 Drive's late announcement gives)", without(p, "drive:share_public")],
    ["a v0.2.5 permission removed (meet:admin)", without(p, "meet:admin")],
    ["a v0.2.5 permission renamed (people:write → people:edit)", p.map((x) => (x === "people:write" ? "people:edit" : x))],
    ["v0.2.5 permissions reordered (tasks:read and tasks:write)", swap(p, p.indexOf("tasks:read"), p.indexOf("tasks:write"))],
    ["v0.2.5 permissions reordered (erp:approve before hello moved after it)", swap(p, p.indexOf("erp:approve"), p.indexOf("hello:read"))],
    ["an unnamed extra permission (drive:share_private)", insertAt(p, p.indexOf("drive:share_public") + 1, "drive:share_private")],
    ["an unnamed extra permission at the end", [...p, "expenses:approve"]],
    ["named additions at the wrong position (drive's after meet's)", [...without(without(without(p, "drive:read"), "drive:write"), "drive:admin")].flatMap((x) => (x === "meet:admin" ? [x, "drive:read", "drive:write", "drive:admin"] : [x]))],
    ["a named addition at the wrong position (drive:share_public after erp:approve)", swap(p, p.indexOf("drive:share_public"), p.indexOf("erp:approve"))],
    ["named additions in another order (expenses:write before expenses:read)", swap(p, p.indexOf("expenses:read"), p.indexOf("expenses:write"))],
    ["named additions in another order (crm:admin before crm:write)", swap(p, p.indexOf("crm:write"), p.indexOf("crm:admin"))],
    ["a named addition missing (crm:write)", without(p, "crm:write")],
    ["a named addition twice", insertAt(p, p.length, "drive:read")],
  ];
  for (const [what, list] of permissionCases) {
    test(`whoami FAIL: ${what}`, () => {
      for (const s of SCRIPTS) expect(errors(expected(golden, s, 32), whoamiAnswer(s, list)).length).toBeGreaterThan(0);
    });
  }
});

/** A frame-4 answer placed at frame n of http--script: the same rows under that frame's id. */
function retarget(actual: LValue, n: number): LValue {
  const id = (parseLossless(rawLine("http--script", n)) as { id: LValue }).id;
  return isLObject(actual) ? { ...actual, id } : actual;
}

describe("named v0.3.0 additions: frame 3 tools/list from the mcp_tools key", () => {
  let dir = "";
  let golden: FramesGolden;
  let v025Tools: LValue[] = [];
  const names = () => v025Tools.map((t) => (isLObject(t) ? String(t.name) : ""));
  const lastOf = (prefix: string) => names().filter((n) => n.startsWith(prefix)).at(-1) ?? "";
  // Named as the mcp_tools key names them: the tool and the tool served right before it.
  const named = () => [
    { name: "drive_items_list", after: lastOf("sign_") },
    { name: "drive_items_get", after: "drive_items_list" },
    { name: "expenses_list", after: lastOf("ui_") },
  ];
  // A named input property of a v0.2.5 tool, as the mcp_tools key names it (pointer into the tool).
  const ASSIGNEES = "/inputSchema/properties/body/properties/assignee_ids";
  /** `t` with an added input property at `ptr`, when it is the tool `name`. */
  const gain = (t: LValue, name: string, ptr = ASSIGNEES): LValue => (isLObject(t) && t.name === name ? { ...t, inputSchema: withAt(t.inputSchema as LValue, inSchema(ptr), PROP) } : t);
  /** A v0.3.0 tools/list answer: the v0.2.5 tools with the three named ones at their place and tasks_create's named property. */
  const served = (): LValue[] => {
    const out: LValue[] = [];
    for (const t of v025Tools.map((x) => gain(x, "tasks_create"))) {
      out.push(t);
      const n = isLObject(t) ? t.name : "";
      if (n === lastOf("sign_")) out.push(tool("drive_items_list"), tool("drive_items_get"));
      if (n === lastOf("ui_")) out.push(tool("expenses_list"));
    }
    return out;
  };

  beforeAll(() => {
    // The merged file: this surface's real key next to an mcp_tools key, as the other surface writes it.
    dir = mkdtempSync(join(tmpdir(), "parity-frames-added-"));
    cpSync(FRAMES, join(dir, "mcp-frames"), { recursive: true });
    cpSync(join(GOLDEN, "mcp-tools.json"), join(dir, "mcp-tools.json"));
    const own = JSON.parse(readFileSync(join(GOLDEN, ADDED_FILE), "utf8")) as Record<string, unknown>;
    const plain = loadGolden(join(dir, "mcp-frames"));
    const list = plain.toolsList as { tools: LValue[] };
    v025Tools = list.tools;
    writeFileSync(join(dir, ADDED_FILE), JSON.stringify({ ...own, mcp_tools: { tools: named(), properties: { tasks_create: [ASSIGNEES] } } }));
    golden = loadGolden(join(dir, "mcp-frames")).golden;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the named tools sit after the tools they name; the v0.3.0 answer matches over HTTP and stdio", () => {
    for (const id of SCRIPTS) {
      const exp = parseLossless(expected(golden, id, 3)) as { result: { tools: { name: string }[] } };
      expect(exp.result.tools).toHaveLength(v025Tools.length + 3);
      expect(exp.result.tools.map((t) => t.name)).toEqual(served().map((t) => (isLObject(t) ? String(t.name) : "")));
      expect(diffMessage(parseLossless(expected(golden, id, 3)), toolsAnswer(id, served()))).toEqual([]);
    }
    // The named input property is the actual one, whatever it holds; the rest of tasks_create compares in full.
    const exp = parseLossless(expected(golden, "http--script", 3)) as { result: { tools: LValue[] } };
    const i = toolIndex(exp.result.tools, "tasks_create");
    expect((exp.result.tools[i] as Record<string, LValue>)[NAMED_PROPERTIES]).toEqual([ASSIGNEES]);
    const other = served().map((t) => (isLObject(t) && t.name === "tasks_create" ? { ...t, inputSchema: withAt(t.inputSchema as LValue, inSchema(ASSIGNEES), { type: "array", items: { type: "string" } }) } : t));
    expect(diffMessage(parseLossless(expected(golden, "http--script", 3)), toolsAnswer("http--script", other))).toEqual([]);
    // The module rows and whoami are named as well, from the same file.
    expect(diffMessage(parseLossless(expected(golden, "stdio--script", 32)), whoamiAnswer("stdio--script", V031_PERMISSIONS))).toEqual([]);
  });

  const cases: [string, () => LValue[]][] = [
    ["the v0.2.5 list (named tools missing)", () => v025Tools],
    ["a named tool missing", () => served().filter((t) => !(isLObject(t) && t.name === "expenses_list"))],
    ["an unnamed extra tool", () => insertAt(served(), toolIndex(served(), "expenses_list") + 1, tool("expenses_export"))],
    ["a named tool at the wrong position (at the end)", () => [...served().filter((t) => !(isLObject(t) && t.name === "expenses_list")), tool("expenses_list")]],
    ["named tools in another order", () => swap(served(), toolIndex(served(), "drive_items_list"), toolIndex(served(), "drive_items_get"))],
    ["a v0.2.5 tool removed", () => served().filter((_, i) => i !== 5)],
    ["a v0.2.5 tool renamed", () => served().map((t, i) => (i === 5 && isLObject(t) ? { ...t, name: `${String(t.name)}_v2` } : t))],
    ["v0.2.5 tools reordered", () => swap(served(), 5, 6)],
    ["a v0.2.5 tool's description changed", () => served().map((t, i) => (i === 5 && isLObject(t) ? { ...t, description: "changed" } : t))],
    ["an addition changes an existing tool (a new input property)", () => served().map((t, i) => (i === 5 && isLObject(t) ? { ...t, inputSchema: { type: "object", properties: { extra: { type: "string" } } } } : t))],
    ["the named input property missing", () => served().map((t) => (isLObject(t) && t.name === "tasks_create" ? (v025Tools[toolIndex(v025Tools, "tasks_create")] as LValue) : t))],
    ["an unnamed input property beside the named one", () => served().map((t) => gain(t, "tasks_create", "/inputSchema/properties/body/properties/watcher_ids"))],
    ["an unnamed input property on another v0.2.5 tool", () => served().map((t) => gain(t, "people_delete", "/inputSchema/properties/receiver"))],
    ["the named input property on the wrong tool (tasks_update)", () => served().map((t) => (isLObject(t) && t.name === "tasks_create" ? (v025Tools[toolIndex(v025Tools, "tasks_create")] as LValue) : gain(t, "tasks_update")))],
    ["the named input property on the wrong tool too (tasks_update as well)", () => served().map((t) => gain(t, "tasks_update"))],
    ["the named input property at another place (top level)", () => served().map((t) => (isLObject(t) && t.name === "tasks_create" ? gain(v025Tools[toolIndex(v025Tools, "tasks_create")] as LValue, "tasks_create", "/inputSchema/properties/assignee_ids") : t))],
    ["the named input property made required", () => served().map((t) => (isLObject(t) && t.name === "tasks_create" ? { ...t, inputSchema: withAt(t.inputSchema as LValue, "/properties/body/required", ["title", "assignee_ids"]) } : t))],
  ];
  for (const [what, list] of cases) {
    test(`tools/list FAIL: ${what}`, () => {
      for (const id of SCRIPTS) expect(errors(expected(golden, id, 3), toolsAnswer(id, list())).length).toBeGreaterThan(0);
    });
  }

  test("with only the mcp_frames key, a tools/list with added tools FAILS against the v0.2.5 list", () => {
    const { golden: own, toolsList } = framesOnly();
    const exp = parseLossless(expected(own, "http--script", 3));
    expect((exp as { result: unknown }).result).toBe("<tools/list>");
    expect(diffMessage(exp, toolsAnswer("http--script", served()), toolsList).filter((d) => d.severity === "error").length).toBeGreaterThan(0);
    expect(diffMessage(exp, toolsAnswer("http--script", v025Tools), toolsList)).toEqual([]);
  });
});

const fresh = () => JSON.parse(readFileSync(join(FRAMES, "index.json"), "utf8")) as FramesGolden;
const entry = (over: Record<string, unknown>) => ({
  mcp_frames: { insert: [{ scenarios: ["http--script"], frames: [{ n: 32, tool: "whoami" }], array: "permissions", items: [{ after: "sign:admin", value: "drive:read" }], ...over }] },
});

const apply = (doc: unknown, toolsList?: LValue) => () => applyNamedAdditions(fresh(), parseLossless(JSON.stringify(doc)), toolsList);

describe("named v0.3.0 additions: a broken entry fails loading", () => {

  test("a well-formed entry loads", () => {
    expect(apply(entry({}))).not.toThrow();
  });
  test("an element to follow that the reply lacks", () => {
    expect(apply(entry({ items: [{ after: "nothing:read", value: "drive:read" }] }))).toThrow("no element nothing:read");
  });
  test("an addition the v0.2.5 reply already has", () => {
    expect(apply(entry({ items: [{ after: "sign:admin", value: "meet:read" }] }))).toThrow("meet:read is already in the reply");
  });
  test("a frame that calls another tool, or another path", () => {
    expect(apply(entry({ frames: [{ n: 32, tool: "list_modules" }] }))).toThrow("does not call list_modules");
    expect(apply(entry({ frames: [{ n: 19, tool: "api_request", path: "/api/me" }], array: "items", key: "id", items: [{ after: "sign", value: DRIVE_ROW }] }))).toThrow("does not ask for /api/me");
  });
  test("a frame that does not exist, an array the result lacks", () => {
    expect(apply(entry({ frames: [{ n: 99, tool: "whoami" }] }))).toThrow("no such frame");
    expect(apply(entry({ array: "roles_and_more" }))).toThrow("no array roles_and_more");
  });
  test("an mcp_tools entry without its place, or naming a tool that is not there", () => {
    const { toolsList } = loadGolden(FRAMES);
    const tl = { from: "mcp_tools", scenarios: ["http--script"], frames: [3], reason: "", ref: "" };
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [{ name: "drive_x" }] } }, toolsList)).toThrow("expected {\"name\": string, \"after\": string or null}");
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [{ name: "drive_x", after: "no_such_tool" }] } }, toolsList)).toThrow("no element no_such_tool");
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [{ name: "whoami", after: null }] } }, toolsList)).toThrow("whoami is already in the reply");
    expect(apply({ mcp_frames: { tools_list: { ...tl, frames: [4] } }, mcp_tools: { tools: [{ name: "drive_x", after: null }] } }, toolsList)).toThrow("not the v0.2.5 tools/list");
  });
  test("mcp_tools properties of a tool v0.2.5 lacks, or a pointer that is no input property", () => {
    const { toolsList } = loadGolden(FRAMES);
    const tl = { from: "mcp_tools", scenarios: ["http--script"], frames: [3], reason: "", ref: "" };
    const ptr = "/inputSchema/properties/x";
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [], properties: { tasks_create: [ptr] } } }, toolsList)).not.toThrow();
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [{ name: "drive_x", after: null }], properties: { drive_x: [ptr] } } }, toolsList)).toThrow("properties of drive_x: not a v0.2.5 tool");
    expect(apply({ mcp_frames: { tools_list: tl }, mcp_tools: { tools: [], properties: { tasks_create: ["/description"] } } }, toolsList)).toThrow("mcp_tools.properties");
  });
  test("insertNamed: items may follow items listed later; strings or objects by key", () => {
    expect(insertNamed(["a", "b"], [{ after: "x", value: "y" }, { after: "a", value: "x" }], undefined, "t")).toEqual(["a", "x", "y", "b"]);
    expect(insertNamed([{ id: "a" }], [{ after: null, value: { id: "z" } }], "id", "t")).toEqual([{ id: "z" }, { id: "a" }]);
  });
});

/** An `mcp_frames.properties` entry for http--added-fields frame 3 (keys_list), with fields replaced. */
const propEntry = (over: Record<string, unknown>) => ({
  mcp_frames: { properties: [{ scenarios: ["http--added-fields"], frames: [{ n: 3, tool: "keys_list" }], at: "/items/*", values: { current: true }, reason: "", ref: "", ...over }] },
});

describe("named v0.3.0 additions: response properties with pinned values (mcp_frames.properties)", () => {
  const { golden } = loadGolden(FRAMES);
  const ADDED = ["http--added-fields", "stdio--added-fields"];
  type Obj = Record<string, LValue>;
  const sortKeys = (v: LValue): LValue => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (isLObject(v)) return Object.fromEntries(Object.keys(v).toSorted().map((k) => [k, sortKeys(v[k] as LValue)]));
    return v;
  };
  /** The v0.2.5 reply of `scenario` frame `n` with `edit` applied to its structured content and to its text JSON (`text` alone: to the text only). */
  function reply(scenario: string, n: number, edit: (doc: Obj) => void, where: "both" | "structured" | "text" = "both"): LValue {
    const r = parseLossless(rawLine(scenario, n));
    if (!isLObject(r) || !isLObject(r.result) || !isLObject(r.result.structuredContent) || !Array.isArray(r.result.content)) throw new Error("not a tool result");
    const change = (doc: LValue, part: "structured" | "text"): LValue => {
      const copy = parseLossless(compact(doc)) as Obj;
      if (where === "both" || where === part) edit(copy);
      return sortKeys(copy);
    };
    const content = r.result.content.map((c) => (isLObject(c) && typeof c.text === "string" ? { ...c, text: compact(change(parseLossless(c.text), "text")) } : c));
    return { ...r, result: { ...r.result, content, structuredContent: change(r.result.structuredContent, "structured") } };
  }
  const items = (d: Obj) => d.items as Obj[];
  const keys = (edit: (i: Obj) => void = () => {}) => (d: Obj) => {
    for (const i of items(d)) Object.assign(i, { follows_owner: false, cannot_reach: [], current: true });
    for (const i of items(d)) edit(i);
  };
  const tasks = (edit: (i: Obj) => void = () => {}) => (d: Obj) => {
    for (const i of items(d)) Object.assign(i, { assignee_ids: ["<fixture:person_id>"] });
    for (const i of items(d)) edit(i);
  };
  const page = (edit: (d: Obj) => void = () => {}) => (d: Obj) => {
    Object.assign(d, { labels: [] });
    edit(d);
  };

  test("the real file names frames 3, 4 and 5 of both scenarios; the expected replies carry the values in both contents", () => {
    const props = (REAL_ADDED.mcp_frames as { properties: { scenarios: string[]; frames: { n: number; tool: string }[]; at: string; values: object; ref: string }[] }).properties;
    expect(props.map((p) => [p.scenarios, p.frames, p.at, p.values, p.ref])).toEqual([
      [ADDED, [{ n: 3, tool: "keys_list" }], "/items/*", { cannot_reach: [], current: true, follows_owner: false }, "v030/key-hint"],
      [ADDED, [{ n: 4, tool: "tasks_list" }], "/items/*", { assignee_ids: ["<fixture:person_id>"] }, "v032/tasks-assignees"],
      [ADDED, [{ n: 5, tool: "docs_page_get" }], "", { labels: [] }, "v032 docs labels"],
    ]);
    for (const id of ADDED) {
      const r = parseLossless(expected(golden, id, 5)) as { result: { structuredContent: Obj; content: { text: string }[] } };
      expect(Object.keys(r.result.structuredContent)).toEqual(Object.keys(r.result.structuredContent).toSorted());
      expect(r.result.structuredContent.labels).toEqual([]);
      expect(Object.keys(JSON.parse(r.result.content[0]?.text ?? "{}") as object)).toContain("labels");
      const k = parseLossless(expected(golden, id, 3)) as { result: { structuredContent: { items: Obj[] }; content: { text: string }[] } };
      expect(k.result.structuredContent.items[0]).toMatchObject({ current: true, follows_owner: false, cannot_reach: [] });
      expect((JSON.parse(k.result.content[0]?.text ?? "{}") as { items: Obj[] }).items[0]).toMatchObject({ current: true, follows_owner: false, cannot_reach: [] });
    }
  });

  test("the v0.3.0 answers match: no difference at all", () => {
    for (const id of ADDED) {
      expect(diffMessage(parseLossless(expected(golden, id, 3)), reply(id, 3, keys()))).toEqual([]);
      expect(diffMessage(parseLossless(expected(golden, id, 4)), reply(id, 4, tasks()))).toEqual([]);
      expect(diffMessage(parseLossless(expected(golden, id, 5)), reply(id, 5, page()))).toEqual([]);
    }
  });

  const cases: [string, number, LValue | ((id: string) => LValue)][] = [
    ["keys: the v0.2.5 answer (named properties missing)", 3, (id) => parseLossless(rawLine(id, 3))],
    ["keys: current missing", 3, (id) => reply(id, 3, keys((i) => delete i.current))],
    ["keys: current false", 3, (id) => reply(id, 3, keys((i) => (i.current = false)))],
    ["keys: cannot_reach not empty", 3, (id) => reply(id, 3, keys((i) => (i.cannot_reach = ["drive"])))],
    ["keys: an unnamed extra property", 3, (id) => reply(id, 3, keys((i) => (i.owner_id = null)))],
    ["keys: the properties in the structured content only", 3, (id) => reply(id, 3, keys(), "structured")],
    ["keys: the properties in the text only", 3, (id) => reply(id, 3, keys(), "text")],
    ["tasks: the v0.2.5 answer", 4, (id) => parseLossless(rawLine(id, 4))],
    ["tasks: no assignee", 4, (id) => reply(id, 4, tasks((i) => (i.assignee_ids = [])))],
    ["tasks: another person", 4, (id) => reply(id, 4, tasks((i) => (i.assignee_ids = ["<uuid>"])))],
    ["tasks: a v0.2.5 property dropped", 4, (id) => reply(id, 4, tasks((i) => delete i.assignee_id))],
    ["page: the v0.2.5 answer", 5, (id) => parseLossless(rawLine(id, 5))],
    ["page: a label", 5, (id) => reply(id, 5, page((d) => (d.labels = ["x"])))],
    ["page: labels inside the space instead", 5, (id) => reply(id, 5, (d) => Object.assign(d.space as Obj, { labels: [] }))],
    ["page: an unnamed extra property", 5, (id) => reply(id, 5, page((d) => (d.group = null)))],
  ];
  for (const [what, n, actual] of cases) {
    test(`FAIL: ${what}`, () => {
      for (const id of ADDED) expect(errors(expected(golden, id, n), typeof actual === "function" ? actual(id) : actual).length).toBeGreaterThan(0);
    });
  }

  test("a well-formed entry loads; an entry for another scenario leaves these replies as recorded", () => {
    expect(apply(propEntry({}))).not.toThrow();
    const g = fresh();
    applyNamedAdditions(g, parseLossless(JSON.stringify(propEntry({ scenarios: ["http--added-fields"] }))));
    const line = (s: string) => g.scenarios.find((x) => x.id === s)?.frames.find((f) => f.n === 3)?.replies[0];
    expect(line("stdio--added-fields")).toBe(rawLine("stdio--added-fields", 3));
    expect(line("http--added-fields")).not.toBe(rawLine("http--added-fields", 3));
  });
  const broken: [string, Record<string, unknown>, string][] = [
    ["a frame that calls another tool", { frames: [{ n: 3, tool: "tasks_list" }] }, "does not call tasks_list"],
    ["a frame that does not exist", { frames: [{ n: 9, tool: "keys_list" }] }, "no such frame"],
    ["a frame without a reply result (the notification)", { frames: [{ n: 2, tool: "keys_list" }] }, "does not call keys_list"],
    ["a property the v0.2.5 reply already has", { values: { name: "x" } }, "already has name"],
    ["a pointer that selects nothing", { at: "/keys/*" }, "/keys does not exist"],
    ["a pointer that is no pointer", { at: "items" }, "is not a JSON pointer"],
    ["no values", { values: {} }, "values names no property"],
    ["values that are no object", { values: [true] }, "expected scenarios, frames, at and values"],
  ];
  for (const [what, over, message] of broken) {
    test(`a broken entry fails loading: ${what}`, () => {
      expect(apply(propEntry(over))).toThrow(message);
    });
  }
});
