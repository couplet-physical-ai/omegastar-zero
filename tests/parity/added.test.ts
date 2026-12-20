import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ADDED_FILE, applyOpenApiAdded, loadOpenApiAdded, type OpenApiAdded } from "./lib/added.ts";
import { at as atPointer, type Json, type JsonObject } from "./lib/json.ts";
import { diffOpenApi } from "./lib/openapi.ts";

const HERE = import.meta.dir;
const GOLDEN_DIR = join(HERE, "golden");
const GOLDEN = JSON.parse(readFileSync(join(GOLDEN_DIR, "openapi.json"), "utf8")) as JsonObject;
const ADDED = loadOpenApiAdded(GOLDEN_DIR) as OpenApiAdded;

type Doc = JsonObject & {
  paths: Record<string, Record<string, JsonObject & { parameters?: JsonObject[]; responses: Record<string, Json> }>>;
  components: { schemas: Record<string, JsonObject & { properties?: Record<string, Json>; required?: string[]; allOf?: JsonObject[] }> };
  tags: JsonObject[];
};

function sorted<T>(object: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(object).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function insertAfter<T>(list: T[], item: T, after: (one: T) => boolean, first: boolean): void {
  list.splice(first ? 0 : list.findIndex(after) + 1, 0, item);
}

function holder(doc: Doc, schema: string, member: number | null, inner?: string) {
  const named = doc.components.schemas[schema];
  const top = (inner === undefined || named === undefined ? named : atPointer(named, inner)) as typeof named;
  if (top === undefined) throw new Error(schema);
  return member === null ? top : ((top.allOf?.[member] ?? {}) as typeof top);
}

/** golden/openapi.json with every named addition put where the code puts it (stand-in content). */
function withAdditions(added: OpenApiAdded = ADDED): Doc {
  const doc = structuredClone(GOLDEN) as Doc;
  for (const mod of Object.values(added.modules)) {
    for (const p of mod.paths ?? []) {
      const item: Record<string, JsonObject & { responses: Record<string, Json> }> = {};
      for (const [method, id] of Object.entries(p.operations)) item[method] = { operationId: id, responses: { "200": { description: "ok" } } };
      doc.paths[p.path] = item;
    }
    doc.paths = sorted(doc.paths);
    for (const name of mod.schemas ?? []) doc.components.schemas[name] = { type: "object" };
    doc.components.schemas = sorted(doc.components.schemas);
    for (const t of mod.tags ?? []) insertAfter(doc.tags, { name: t.name }, (tag) => tag.name === t.after, t.after === null);
    for (const p of mod.properties ?? []) {
      const h = holder(doc, p.schema, p.member, p.at);
      h.properties = sorted({ ...h.properties, [p.name]: { type: "string" } });
      if (p.required) insertAfter((h.required ??= []), p.name, (one) => one === p.required_after, p.required_after === null);
    }
    for (const p of mod.parameters ?? []) {
      const [method = "", path = ""] = p.operation.split(" ");
      const op = doc.paths[path]?.[method.toLowerCase()];
      if (op === undefined) throw new Error(p.operation);
      const param = { in: p.in, name: p.name, required: false, schema: { type: "string" } };
      insertAfter((op.parameters ??= []), param, (one) => `${String(one.in)} ${String(one.name)}` === p.after, p.after === null);
    }
    for (const [key, codes] of Object.entries(mod.responses ?? {})) {
      const [method = "", path = ""] = key.split(" ");
      const op = doc.paths[path]?.[method.toLowerCase()];
      if (op === undefined) throw new Error(key);
      for (const code of codes) op.responses[code] = { description: "added" };
      op.responses = sorted(op.responses);
    }
  }
  return doc;
}

/** BEHAVIOUR errors of `actual` against golden/openapi.json with the named additions applied, as "field: message". */
function errors(actual: Doc, added: OpenApiAdded = ADDED): string[] {
  const applied = applyOpenApiAdded(GOLDEN, actual, added);
  const section = diffOpenApi(GOLDEN, applied.doc, { actualLabel: "actual", goldenLabel: "golden" });
  return [...applied.findings, ...section.findings].filter((f) => f.severity === "error").map((f) => `${f.group.join(" › ")} ${f.field}: ${f.message ?? ""}`);
}

function operationAt(doc: Doc, path: string, method: string) {
  const one = doc.paths[path]?.[method];
  if (one === undefined) throw new Error(`${method} ${path}`);
  return one;
}

function schemaAt(doc: Doc, name: string) {
  const one = doc.components.schemas[name];
  if (one === undefined) throw new Error(name);
  return one;
}

const PEOPLE = "/api/v1/people/{id}";

/** The finding each negative case must produce (the reason it fails, not just any error). */
const WHY: Record<string, RegExp> = {
  "an operation removed": /DELETE people\.delete operation: only in golden/,
  "a path removed": /GET people\.list operation: only in golden/,
  "an operationId renamed": /DELETE people\.delete operationId/,
  "a path renamed": /people\/\{id\} .*only in golden \(actual has people\.delete/,
  "two paths reordered": /paths order/,
  "two tags reordered": /tags order/,
  "a tag removed": /tags: only in golden: people/,
  "two parameters of an operation reordered": /parameters order/,
  "a parameter changed": /parameter path id description/,
  "a response removed": /responses: only in golden: 404/,
  "a summary changed": /GET people\.list summary/,
  "a property removed": /Task \/properties\/assignee_id/,
  "a property renamed": /Task \/properties\/assignee/,
  "a property's type changed": /Task \/properties\/title\/type/,
  "a required entry removed": /Task \/required: only in golden: title/,
  "an operation at a new path": /GET drive\.extra operation: only in actual/,
  "an operation on a named path": /drive\/quota operations: the path's operations are not the named ones/,
  "an operation on a v0.2.5 path": /PUT people\.replace operation: only in actual/,
  "a property": /Task \/properties\/watchers/,
  "a parameter": /parameters: only in actual: query force/,
  "a response": /responses: only in actual: 429/,
  "a tag": /tags: only in actual: extra/,
  "the added parameter before a v0.2.5 one": /query receiver place: not in its place/,
  "an added tag moved to the end": /tag drive place: not in its place/,
  "an added path out of key order": /drive\/quota place: not in its place/,
  "an added schema out of key order": /DriveItem place: not in its place/,
  "an added property out of key order": /Task\.assignee_ids place: not in its place/,
  "an added required entry moved": /DocsPage\.labels required place/,
  "an added property moved to another schema": /TaskPatch\.assignee_ids property: named addition missing/,
};

describe("golden/added-0.3.0.json openapi", () => {
  test("names the 0.3.0 additions: operations once each, a tag for every new module, people.delete receiver, 11 properties", () => {
    const ops = Object.values(ADDED.modules).flatMap((m) => (m.paths ?? []).flatMap((p) => Object.values(p.operations)));
    expect(ops.length).toBeGreaterThan(0);
    expect(new Set(ops).size).toBe(ops.length);
    // A new module is named whole: paths and a tag of its own.
    for (const id of ADDED.modules_added ?? []) expect([id, (ADDED.modules[id]?.paths ?? []).length > 0, (ADDED.modules[id]?.tags ?? []).length]).toEqual([id, true, 1]);
    expect(ADDED.modules.people?.parameters?.map((p) => `${p.operation} ${p.in} ${p.name} ${p.required}`)).toEqual(["DELETE /api/v1/people/{id} query receiver false"]);
    expect(Object.values(ADDED.modules).flatMap((m) => (m.properties ?? []).map((p) => `${p.schema}${p.at ?? ""}.${p.name}`))).toEqual([
      "KeyView.follows_owner",
      "KeyView.cannot_reach",
      "KeyView.current",
      "Items_KeyView/properties/items/items.follows_owner",
      "Items_KeyView/properties/items/items.cannot_reach",
      "Items_KeyView/properties/items/items.current",
      "Task.assignee_ids",
      "NewTask.assignee_ids",
      "TaskPatch.assignee_ids",
      "DocsPage.labels",
      "ContributedSpace.group",
    ]);
    // Every named tag belongs to a new module and follows a v0.2.5 tag or another named one.
    const tags = Object.values(ADDED.modules).flatMap((m) => m.tags ?? []);
    const v025Tags = new Set(((GOLDEN.tags ?? []) as { name: string }[]).map((t) => t.name));
    for (const t of tags) expect([t.name, v025Tags.has(String(t.after)) || tags.some((o) => o.name === t.after)]).toEqual([t.name, true]);
  });
});

describe("named additions", () => {
  test("the golden plus exactly the named additions, in place, matches with no finding", () => {
    const applied = applyOpenApiAdded(GOLDEN, withAdditions(), ADDED);
    expect(applied.findings).toEqual([]);
    expect(applied.found).toBe(applied.named);
    expect(applied.named).toBeGreaterThan(0);
    const section = diffOpenApi(GOLDEN, applied.doc, { actualLabel: "actual", goldenLabel: "golden" });
    expect(section.findings).toEqual([]);
    // What is left is v0.2.5's document byte for byte.
    expect(JSON.stringify(applied.doc)).toBe(JSON.stringify(GOLDEN));
  });

  test("without a golden/added-0.3.0.json openapi key nothing is named", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-parity-added-"));
    try {
      expect(loadOpenApiAdded(dir)).toBeUndefined();
      writeFileSync(join(dir, ADDED_FILE), JSON.stringify({ mcp_tools: {} }));
      expect(loadOpenApiAdded(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Each case must FAIL the check (at least one BEHAVIOUR error).
describe("negative: a v0.2.5 element removed, renamed, reordered or changed fails", () => {
  const cases: [string, (doc: Doc) => void][] = [
    ["an operation removed", (doc) => delete doc.paths[PEOPLE]?.delete],
    ["a path removed", (doc) => delete doc.paths["/api/v1/people"]],
    ["an operationId renamed", (doc) => (operationAt(doc, PEOPLE, "delete").operationId = "people.remove")],
    [
      "a path renamed",
      (doc) => {
        doc.paths["/api/v1/people/{person}"] = doc.paths[PEOPLE] ?? {};
        delete doc.paths[PEOPLE];
        doc.paths = sorted(doc.paths);
      },
    ],
    [
      "two paths reordered",
      (doc) => {
        const keys = Object.keys(doc.paths);
        const [a = "", b = ""] = [keys[3], keys[4]];
        const swapped = keys.map((k) => (k === a ? b : k === b ? a : k));
        doc.paths = Object.fromEntries(swapped.map((k) => [k, doc.paths[k] ?? {}]));
      },
    ],
    [
      "two tags reordered",
      (doc) => {
        const [a, b] = [doc.tags[0], doc.tags[1]];
        if (a === undefined || b === undefined) throw new Error("tags");
        doc.tags[0] = b;
        doc.tags[1] = a;
      },
    ],
    ["a tag removed", (doc) => doc.tags.splice(doc.tags.findIndex((t) => t.name === "people"), 1)],
    [
      "two parameters of an operation reordered",
      (doc) => {
        const params = operationAt(doc, "/api/v1/people", "get").parameters ?? [];
        expect(params.length).toBeGreaterThan(1);
        params.reverse();
      },
    ],
    ["a parameter changed", (doc) => (operationAt(doc, PEOPLE, "delete").parameters?.[0] ?? {}).description = "changed"],
    ["a response removed", (doc) => delete operationAt(doc, PEOPLE, "delete").responses["404"]],
    ["a summary changed", (doc) => (operationAt(doc, "/api/v1/people", "get").summary = "changed")],
    ["a property removed", (doc) => delete schemaAt(doc, "Task").properties?.assignee_id],
    [
      "a property renamed",
      (doc) => {
        const props = schemaAt(doc, "Task").properties ?? {};
        props.assignee = props.assignee_id ?? null;
        delete props.assignee_id;
      },
    ],
    ["a property's type changed", (doc) => ((schemaAt(doc, "Task").properties ?? {}).title = { type: "integer" })],
    ["a required entry removed", (doc) => (schemaAt(doc, "Task").required = (schemaAt(doc, "Task").required ?? []).filter((r) => r !== "title"))],
  ];
  for (const [name, change] of cases) {
    test(name, () => {
      const doc = withAdditions();
      change(doc);
      const found = errors(doc);
      expect(found.length).toBeGreaterThan(0);
      expect(found.some((e) => (WHY[name] ?? /./).test(e))).toBe(true);
    });
  }
});

describe("negative: an unnamed extra item fails", () => {
  const cases: [string, (doc: Doc) => void][] = [
    [
      "an operation at a new path",
      (doc) => {
        doc.paths["/api/v1/drive/extra"] = { get: { operationId: "drive.extra", responses: { "200": { description: "ok" } } } };
        doc.paths = sorted(doc.paths);
      },
    ],
    ["an operation on a named path", (doc) => ((doc.paths["/api/v1/drive/quota"] ?? {}).delete = { operationId: "drive.quota_delete", responses: {} })],
    ["an operation on a v0.2.5 path", (doc) => ((doc.paths[PEOPLE] ?? {}).put = { operationId: "people.replace", responses: {} })],
    ["a property", (doc) => (schemaAt(doc, "Task").properties = sorted({ ...schemaAt(doc, "Task").properties, watchers: { type: "string" } }))],
    ["a parameter", (doc) => operationAt(doc, PEOPLE, "delete").parameters?.push({ in: "query", name: "force", required: false, schema: { type: "boolean" } })],
    ["a response", (doc) => (operationAt(doc, PEOPLE, "delete").responses["429"] = { description: "slow down" })],
    ["a tag", (doc) => doc.tags.push({ name: "extra" })],
  ];
  for (const [name, change] of cases) {
    test(name, () => {
      const doc = withAdditions();
      change(doc);
      const found = errors(doc);
      expect(found.length).toBeGreaterThan(0);
      expect(found.some((e) => (WHY[name] ?? /./).test(e))).toBe(true);
    });
  }

  test("a named addition missing from the document", () => {
    const doc = withAdditions();
    delete doc.paths["/api/v1/drive/quota"];
    expect(errors(doc).some((e) => e.includes("named addition missing"))).toBe(true);
  });

  test("a named property of an inline schema missing from the document", () => {
    const doc = withAdditions();
    delete holder(doc, "Items_KeyView", null, "/properties/items/items").properties?.follows_owner;
    expect(errors(doc).some((e) => /Items_KeyView\.follows_owner property: named addition missing/.test(e))).toBe(true);
  });
});

describe("negative: a named addition at the wrong place fails", () => {
  const cases: [string, (doc: Doc) => void][] = [
    [
      "the added parameter before a v0.2.5 one",
      (doc) => {
        const params = operationAt(doc, PEOPLE, "delete").parameters ?? [];
        params.unshift(params.pop() ?? {});
      },
    ],
    [
      "an added tag moved to the end",
      (doc) => {
        const i = doc.tags.findIndex((t) => t.name === "drive");
        doc.tags.push(...doc.tags.splice(i, 1));
      },
    ],
    [
      "an added path out of key order",
      (doc) => {
        const item = doc.paths["/api/v1/drive/quota"] ?? {};
        delete doc.paths["/api/v1/drive/quota"];
        doc.paths["/api/v1/drive/quota"] = item;
      },
    ],
    [
      "an added schema out of key order",
      (doc) => {
        const one = schemaAt(doc, "DriveItem");
        delete doc.components.schemas.DriveItem;
        doc.components.schemas.DriveItem = one;
      },
    ],
    [
      "an added property out of key order",
      (doc) => {
        const props = schemaAt(doc, "Task").properties ?? {};
        const one = props.assignee_ids ?? null;
        delete props.assignee_ids;
        props.assignee_ids = one;
      },
    ],
    [
      "an added required entry moved",
      (doc) => {
        const page = holder(doc, "DocsPage", 1);
        page.required = [...(page.required ?? []).filter((r) => r !== "labels"), "labels"];
      },
    ],
    [
      "an added property moved to another schema",
      (doc) => {
        delete schemaAt(doc, "TaskPatch").properties?.assignee_ids;
        schemaAt(doc, "Project").properties = sorted({ ...schemaAt(doc, "Project").properties, assignee_ids: { type: "string" } });
      },
    ],
  ];
  for (const [name, change] of cases) {
    test(name, () => {
      const doc = withAdditions();
      change(doc);
      const found = errors(doc);
      expect(found.length).toBeGreaterThan(0);
      expect(found.some((e) => (WHY[name] ?? /./).test(e))).toBe(true);
    });
  }
});

describe("negative: an addition that changes an existing request or reply fails", () => {
  test("the added parameter made required", () => {
    const doc = withAdditions();
    const receiver = (operationAt(doc, PEOPLE, "delete").parameters ?? []).find((p) => p.name === "receiver");
    if (receiver === undefined) throw new Error("receiver");
    receiver.required = true;
    expect(errors(doc).some((e) => e.includes("must be optional"))).toBe(true);
  });

  test("an added property made required in a schema v0.2.5 requests use", () => {
    const doc = withAdditions();
    schemaAt(doc, "NewTask").required = [...(schemaAt(doc, "NewTask").required ?? []), "assignee_ids"];
    expect(errors(doc).length).toBeGreaterThan(0);
    // Even when the named list says so.
    const named = structuredClone(ADDED);
    const prop = named.modules.tasks?.properties?.find((p) => p.schema === "NewTask");
    if (prop === undefined) throw new Error("NewTask");
    prop.required = true;
    prop.required_after = "title";
    expect(errors(doc, named).some((e) => e.includes("requests use"))).toBe(true);
  });

  test("an added property no longer required in a reply that names it required", () => {
    const doc = withAdditions();
    schemaAt(doc, "Task").required = (schemaAt(doc, "Task").required ?? []).filter((r) => r !== "assignee_ids");
    expect(errors(doc).length).toBeGreaterThan(0);
  });

  test("an addition that replaces a v0.2.5 property (old one dropped)", () => {
    const doc = withAdditions();
    delete schemaAt(doc, "Task").properties?.assignee_id;
    expect(errors(doc).length).toBeGreaterThan(0);
  });

  test("an addition that replaces a v0.2.5 path's operation", () => {
    const doc = withAdditions();
    operationAt(doc, PEOPLE, "delete").responses = { "204": { description: "deleted" } };
    expect(errors(doc).length).toBeGreaterThan(0);
  });

  test("a v0.2.5 path, schema, tag, property, parameter or response named as an addition is still compared, and is an error", () => {
    const named = structuredClone(ADDED);
    named.modules.people = {
      paths: [{ path: "/api/v1/people", operations: { get: "people.list", post: "people.create" } }],
      schemas: ["Task"],
      tags: [{ name: "people", after: "access" }],
      properties: [{ schema: "Task", name: "title", member: null, required: true, required_after: "ref" }],
      parameters: [{ operation: "DELETE /api/v1/people/{id}", in: "path", name: "id", required: true, after: null }],
      responses: { "DELETE /api/v1/people/{id}": ["404"] },
    };
    const found = errors(withAdditions(ADDED), named).filter((e) => e.includes("v0.2.5 has this"));
    expect(found.length).toBe(6);
    // And a change to such an item is still a difference against the golden.
    const doc = withAdditions(ADDED);
    operationAt(doc, "/api/v1/people", "get").summary = "changed";
    expect(errors(doc, named).some((e) => e.includes("summary"))).toBe(true);
  });
});

/** `doc` without the module parts under these path prefixes and without these schemas (a module that is off). */
function without(doc: Doc, prefixes: string[], schemas: string[], tags: string[] = []): Doc {
  const out = structuredClone(doc);
  for (const key of Object.keys(out.paths)) if (prefixes.some((p) => key === p || key.startsWith(`${p}/`))) delete out.paths[key];
  for (const name of schemas) delete out.components.schemas[name];
  out.tags = out.tags.filter((t) => !tags.includes(String(t.name)));
  return out;
}

/** How many additions the real file names, counted on a document that has every one of them. */
const ALL_NAMED = applyOpenApiAdded(GOLDEN, withAdditions(), ADDED).named;

const TASKS_OFF = [["/api/v1/tasks", "/api/v1/docs"], ["Task", "NewTask", "TaskPatch", "DocsPage"], ["tasks", "docs"]] as const;

describe("a module that is off: its named additions are not expected", () => {
  test("a default-like document without tasks and docs: no finding, the rest is its golden byte for byte", () => {
    const golden = without(structuredClone(GOLDEN) as Doc, [...TASKS_OFF[0]], [...TASKS_OFF[1]], [...TASKS_OFF[2]]);
    const actual = without(withAdditions(), [...TASKS_OFF[0]], [...TASKS_OFF[1]], [...TASKS_OFF[2]]);
    const applied = applyOpenApiAdded(golden, actual, ADDED);
    expect(applied.findings).toEqual([]);
    expect(applied.found).toBe(applied.named);
    // All of them less the tasks path and the four properties of Task, NewTask, TaskPatch and DocsPage.
    expect(applied.named).toBe(ALL_NAMED - 5);
    expect(JSON.stringify(applied.doc)).toBe(JSON.stringify(golden));
  });

  test("a whole new module that is off (drive): no finding", () => {
    const drive = ADDED.modules.drive;
    const golden = structuredClone(GOLDEN) as Doc;
    const actual = without(withAdditions(), ["/api/v1/drive"], drive?.schemas ?? [], ["drive"]);
    const applied = applyOpenApiAdded(golden, actual, ADDED);
    expect(applied.findings).toEqual([]);
    expect(applied.named).toBe(ALL_NAMED - (drive?.paths?.length ?? 0) - (drive?.schemas?.length ?? 0) - (drive?.tags?.length ?? 0));
  });

  test("the Task schema present without assignee_ids: fails", () => {
    const golden = without(structuredClone(GOLDEN) as Doc, [...TASKS_OFF[0]], [...TASKS_OFF[1]], [...TASKS_OFF[2]]);
    const actual = without(withAdditions(), [...TASKS_OFF[0]], ["NewTask", "TaskPatch", "DocsPage"], [...TASKS_OFF[2]]);
    delete schemaAt(actual, "Task").properties?.assignee_ids;
    const found = applyOpenApiAdded(golden, actual, ADDED).findings.map((f) => `${f.group.join(" › ")} ${f.field}: ${f.message ?? ""}`);
    expect(found.some((e) => /tasks Task\.assignee_ids property: named addition missing/.test(e))).toBe(true);
  });

  test("tasks present without the assignees path: fails", () => {
    const actual = withAdditions();
    delete actual.paths["/api/v1/tasks/items/{task}/assignees/{person}"];
    expect(errors(actual).some((e) => /assignees\/\{person\} path: named addition missing/.test(e))).toBe(true);
  });

  test("drive partly present (one path left): its missing additions fail", () => {
    const drive = ADDED.modules.drive;
    const keep = drive?.paths?.[0]?.path ?? "";
    const actual = withAdditions();
    for (const p of drive?.paths ?? []) if (p.path !== keep) delete actual.paths[p.path];
    expect(errors(actual).filter((e) => e.includes("named addition missing")).length).toBe((drive?.paths?.length ?? 1) - 1);
  });
});

describe("check.ts --openapi with the named additions", () => {
  let scratch = "";
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "omz-parity-added-check-"));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  function check(doc: Doc, ...more: string[]): { code: number | null; stdout: string } {
    const file = join(scratch, "actual.json");
    writeFileSync(file, JSON.stringify(doc));
    const r = spawnSync(process.execPath, [join(HERE, "check.ts"), "--openapi", file, ...more], { cwd: HERE, encoding: "utf8", timeout: 60000, env: { ...process.env, NO_COLOR: "1" } });
    return { code: r.status, stdout: r.stdout };
  }

  test("exactly the named additions in place: exit 0, every addition counted", () => {
    const r = check(withAdditions());
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/additions (\d+) named \/ \1 in place/);
    expect(r.stdout).toContain("v0.2.5 part byte for byte the golden");
  });

  test("a module new since v0.2.5 sliced alone: its operations are all named, exit 0", () => {
    const r = check(withAdditions(), "--module", "drive");
    expect(r.code).toBe(0);
  });

  test("an unnamed extra operation: exit 1", () => {
    const doc = withAdditions();
    (doc.paths[PEOPLE] ?? {}).put = { operationId: "people.replace", responses: {} };
    expect(check(doc).code).toBe(1);
  });

  test("a named addition at the wrong place: exit 1", () => {
    const doc = withAdditions();
    const params = operationAt(doc, PEOPLE, "delete").parameters ?? [];
    params.unshift(params.pop() ?? {});
    expect(check(doc).code).toBe(1);
  });

  test("the v0.2.5 document without the additions: exit 1 (named additions missing)", () => {
    expect(check(structuredClone(GOLDEN) as Doc).code).toBe(1);
  });
});
