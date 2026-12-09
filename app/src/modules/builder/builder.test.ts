import { describe, expect, it } from "vitest";

import { resolve, emptyLayout } from "../../platform/layout";
import { openapiFor, singular, typesFor } from "../../platform/typegen";
import type { ApiSpec, Overlay } from "../../platform/types";
import { ordered, previewOverlays } from "./LayoutTab";
import { addedAddress, appendOp, describeOp } from "./ops";
import { parseRoute, routePath } from "./route";
import {
  dropsFor,
  localIssues,
  newSpec,
  parseDefault,
  parseList,
  removeField,
  renameField,
  setFieldType,
  setUnique,
  slugify,
  stripFrom,
} from "./specEdit";

const tasks: ApiSpec = {
  title: "Tasks",
  fields: { title: { type: "string", required: true }, state: { type: "enum", values: ["open", "done"] }, owner: { type: "person" } },
  search: ["title"],
  title_field: "title",
  rules: { unique: [{ name: "title", fields: ["title"] }], immutable: ["owner"], transitions: { state: { allowed: { open: ["done"] } } } },
};
const none: ReadonlySet<string> = new Set();
const stored: ReadonlySet<string> = new Set(["title", "state", "owner"]);

describe("spec edits", () => {
  it("renames a field everywhere, keeping its place", () => {
    const c = renameField(tasks, "owner", "assignee", none);
    expect(Object.keys(c.fields)).toEqual(["title", "state", "assignee"]);
    expect(c.rules?.immutable).toEqual(["assignee"]);
    expect(c.fields.assignee?.from).toBeUndefined();
    const t = renameField(tasks, "title", "name", none);
    expect(t.title_field).toBe("name");
    expect(t.search).toEqual(["name"]);
    expect(t.rules?.unique).toEqual([{ name: "title", fields: ["name"] }]);
    expect(renameField(tasks, "state", "status", none).rules?.transitions).toEqual({ status: { allowed: { open: ["done"] } } });
    expect(renameField(tasks, "title", "state", none)).toBe(tasks);
  });

  it("marks a stored field's rename with its stored name, and clears it when renamed back", () => {
    const once = renameField(tasks, "owner", "assignee", stored);
    expect(once.fields.assignee?.from).toBe("owner");
    const twice = renameField(once, "assignee", "lead", stored);
    expect(twice.fields.lead?.from).toBe("owner");
    expect(renameField(twice, "lead", "owner", stored).fields.owner?.from).toBeUndefined();
    expect(dropsFor(twice, stored)).toEqual([]);
    expect(stripFrom(twice).fields.lead).toEqual({ type: "person" });
  });

  it("removes a field and every mention of it, and lists stored ones to drop", () => {
    const c = removeField(tasks, "title");
    expect(Object.keys(c.fields)).toEqual(["state", "owner"]);
    expect(c.title_field).toBeUndefined();
    expect(c.search).toEqual([]);
    expect(c.rules?.unique).toEqual([]);
    expect(removeField(tasks, "state").rules?.transitions).toEqual({});
    expect(dropsFor(c, stored)).toEqual(["title"]);
    expect(dropsFor(c, none)).toEqual([]);
  });

  it("toggles a single-field unique key", () => {
    expect(setUnique(tasks, "state", true).rules?.unique?.map((u) => u.name)).toEqual(["title", "state"]);
    expect(setUnique(tasks, "title", false).rules?.unique).toEqual([]);
    expect(setUnique(tasks, "a_very_long_field_name_indeed", true).rules?.unique?.[1]?.name).toBe("a_very_long_field_name_i");
  });

  it("keeps only the keys a new type takes", () => {
    expect(setFieldType({ type: "enum", values: ["a"], required: true, title: "S" }, "string")).toEqual({ type: "string", required: true, title: "S" });
    expect(setFieldType({ type: "string" }, "enum")).toEqual({ type: "enum", values: [] });
    expect(setFieldType({ type: "string" }, "array")).toEqual({ type: "array", items: { type: "string" } });
    expect(setFieldType({ type: "string", from: "old" }, "ref")).toEqual({ type: "ref", to: "", from: "old" });
    expect(setFieldType({ type: "person", default: "$actor" }, "person")).toEqual({ type: "person", default: "$actor" });
    expect(setFieldType({ type: "person", default: "$actor" }, "string")).toEqual({ type: "string" });
  });

  it("reads defaults by type", () => {
    expect(parseDefault({ type: "integer" }, "3").default).toBe(3);
    expect(parseDefault({ type: "boolean" }, "true").default).toBe(true);
    expect(parseDefault({ type: "json" }, '{"a":1}').default).toEqual({ a: 1 });
    expect(parseDefault({ type: "date" }, "$today").default).toBe("$today");
    expect(parseDefault({ type: "string", default: "x" }, " ").default).toBeUndefined();
  });

  it("parses lists and slugs", () => {
    expect(parseList(" a, b,,a ,c ")).toEqual(["a", "b", "c"]);
    expect(slugify("Purchase Requests!")).toBe("purchase-requests");
    expect(slugify("2026 plan")).toBe("x-2026-plan");
    expect(slugify("a".repeat(40)).length).toBe(30);
  });

  it("finds problems before the server does", () => {
    expect(localIssues("tasks", newSpec("Tasks"))).toEqual([]);
    const bad: ApiSpec = { title: " ", fields: { s: { type: "enum", values: [] }, r: { type: "ref" }, Bad: { type: "string" } } };
    expect(localIssues("T", bad)).toEqual([
      "The slug needs 1-30 lowercase letters, digits or dashes, starting with a letter.",
      "The API needs a title.",
      "s: an enum needs at least one value.",
      "r: pick the API the reference points at.",
      "Bad: field names start with a letter and use lowercase letters, digits or _.",
    ]);
    expect(localIssues("t", { title: "x", fields: {} })).toEqual(["Add at least one field."]);
  });
});

describe("typegen", () => {
  it("names types in the singular", () => {
    expect(singular("tasks")).toBe("Task");
    expect(singular("entries")).toBe("Entry");
    expect(singular("low-stock")).toBe("LowStock");
    expect(singular("address")).toBe("Address");
  });

  it("writes item, new and patch interfaces", () => {
    const ts = typesFor("tasks", { ...tasks, fields: { ...tasks.fields, code: { type: "string", sequence: { format: "T-{n}" } } } });
    expect(ts).toContain("export interface Task {\n  id: string;");
    expect(ts).toContain('  state?: "open" | "done";');
    expect(ts).toContain("export interface NewTask {\n  title: string;");
    expect(ts).toContain('  title?: string;\n  state?: "open" | "done" | null;');
    expect(ts).toContain("  /** Assigned by the server. */\n  code?: string;");
    expect(ts.split("code?:").length).toBe(2);
  });

  it("describes the generated routes in OpenAPI", () => {
    const doc = openapiFor("work", tasks) as { paths: Record<string, Record<string, { operationId: string }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(Object.keys(doc.paths)).toEqual(["/api/v1/x/work", "/api/v1/x/work/_query", "/api/v1/x/work/_batch", "/api/v1/x/work/{id}"]);
    expect(doc.paths["/api/v1/x/work/{id}"]?.delete?.operationId).toBe("x.work.delete");
    expect(doc.components.schemas.NewWork?.required).toEqual(["title"]);
    const locked = openapiFor("work", { ...tasks, rules: { append_only: true } }) as typeof doc;
    expect(locked.paths["/api/v1/x/work/{id}"]?.delete).toBeUndefined();
    expect(locked.paths["/api/v1/x/work/{id}"]?.patch).toBeUndefined();
  });
});

const o = (slug: string, priority: number, title: string): Overlay => ({
  slug,
  name: slug,
  scope: slug === "org" ? "org" : "audience",
  audience: { everyone: false, people: [], roles: [], groups: [] },
  priority,
  enabled: true,
  locked: false,
  ops: [{ op: "add", parent: "space", node: { id: slug, title } }],
  revision: 1,
});

describe("layout ops", () => {
  it("folds a rename into the previous rename or the add that made the node", () => {
    const a = appendOp([{ op: "set", target: "space:x", values: { title: "A" } }], { op: "set", target: "space:x", values: { title: "B" } });
    expect(a).toEqual([{ op: "set", target: "space:x", values: { title: "B" } }]);
    const add = appendOp([{ op: "add", parent: "page:p", node: { id: "v", kind: "section", props: { a: 1 } } }], { op: "set", target: "page:p/section:v", values: { title: "T", props: { b: 2 } } });
    expect(add).toEqual([{ op: "add", parent: "page:p", node: { id: "v", kind: "section", title: "T", props: { a: 1, b: 2 } } }]);
    expect(appendOp([{ op: "hide", target: "space:x" }], { op: "show", target: "space:x" })).toEqual([{ op: "show", target: "space:x" }]);
    expect(appendOp([{ op: "add", parent: "space", node: { id: "x" } }], { op: "remove", target: "space:x" })).toEqual([]);
    expect(appendOp([{ op: "hide", target: "space:x" }], { op: "hide", target: "space:y" })).toHaveLength(2);
  });

  it("knows the address an add makes", () => {
    expect(addedAddress({ op: "add", parent: "space", node: { id: "s" } })).toBe("space:s");
    expect(addedAddress({ op: "add", parent: "page", node: { id: "plugin:a/b" } })).toBe("page:plugin%3Aa%2Fb");
    expect(addedAddress({ op: "add", parent: "space:s", node: { id: "n" } })).toBe("space:s/nav:n");
    expect(addedAddress({ op: "add", parent: "page:p", node: { id: "v" } })).toBe("page:p/section:v");
  });

  it("describes ops", () => {
    expect(describeOp({ op: "set", target: "space:x", values: { title: "A" } })).toBe('Rename x to "A"');
    expect(describeOp({ op: "move", target: "space:x", index: 0 })).toBe("Move x to position 1");
    expect(describeOp({ op: "move", target: "space:x/nav:a", parent: "space:y", before: "b" })).toBe("Move x › a into y before b");
    expect(describeOp({ op: "add", parent: "space", node: { id: "s", title: "S" } })).toBe('Add space "S"');
    expect(describeOp({ op: "add", parent: "page", node: { id: "p" } })).toBe('Add page "p"');
    expect(describeOp({ op: "add", parent: "page:plugin%3Aa%2Fb", node: { id: "v", label: "V" } })).toBe('Add "V" to plugin:a/b');
    expect(describeOp({ op: "remove", target: "bogus" })).toBe("Remove bogus");
  });

  it("previews the org layer plus the selected one, in order", () => {
    const all = [o("b", 2, "B"), o("org", 0, "Org"), o("a", 1, "A")];
    expect(ordered(all).map((x) => x.slug)).toEqual(["org", "a", "b"]);
    expect(ordered([o("a", 1, "A")]).map((x) => x.slug)).toEqual(["org", "a"]);
    const layout = resolve(emptyLayout(), previewOverlays(all, "b"));
    expect(layout.spaces.map((s) => s.id)).toEqual(["org", "b"]);
  });
});

describe("builder routes", () => {
  it.each([
    ["/builder", { tab: "apis" }],
    ["/builder/apis/tasks", { tab: "apis", api: "tasks" }],
    ["/builder/apis/tasks/records", { tab: "apis", api: "tasks", records: true }],
    ["/builder/layout", { tab: "layout" }],
    ["/builder/plugins", { tab: "plugins" }],
  ])("%s", (path, route) => {
    expect(parseRoute(path)).toEqual(route);
    expect(parseRoute(routePath(parseRoute(path)))).toEqual(route);
  });
});
