// Human output leaves out the response properties added since v0.2.5, so tables keep v0.2.5's columns.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ADDED_PROPERTIES, answerSchema, withoutAdded } from "./added.ts";
import { render } from "./render.ts";

const ADDED_FILE = join(import.meta.dir, "../../../tests/parity/golden/added-0.3.0.json");

interface Named {
  schema: string;
  at?: string | null;
  member?: number | null;
  name: string;
}

const KEY = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    created_at: { type: "string" },
    follows_owner: { type: "boolean" },
    cannot_reach: { type: "array", items: { type: "string" } },
    current: { type: "boolean" },
  },
};

const doc = {
  paths: {
    "/api/keys": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Items_KeyView" } } } } } } },
    "/api/keys/{id}": { delete: { responses: { "204": {} } } },
    "/api/v1/tasks": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Items_Task" } } } } } } },
    "/api/v1/docs/pages/{id}": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/DocsPage" } } } } } } },
    "/api/v1/server/update": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateView" } } } } } } },
  },
  components: {
    schemas: {
      KeyView: KEY,
      Items_KeyView: { type: "object", properties: { items: { type: "array", items: KEY }, next_cursor: { type: ["string", "null"] } } },
      Task: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" }, assignee_id: { type: ["string", "null"] }, assignee_ids: { type: "array" } },
      },
      Items_Task: { type: "object", properties: { items: { type: "array", items: { $ref: "#/components/schemas/Task" } } } },
      DocsPageSummary: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } },
      DocsPage: {
        allOf: [{ $ref: "#/components/schemas/DocsPageSummary" }, { type: "object", properties: { labels: { type: "array" }, content: { type: "string" } } }],
      },
      UpdateView: { type: "object", properties: { current: { type: "string" } } },
    },
  },
};

const shown = (path: string, method: string, value: unknown) => withoutAdded(value as never, answerSchema(doc, method, path), doc);

describe("added properties", () => {
  test("the list is the openapi part of the parity file", () => {
    const file = JSON.parse(readFileSync(ADDED_FILE, "utf8")) as { openapi: { modules: Record<string, { properties?: Named[] }> } };
    const named = Object.values(file.openapi.modules).flatMap((module) =>
      (module.properties ?? []).map((p) => ({
        schema: p.schema,
        ...(p.at === undefined || p.at === null ? {} : { at: p.at }),
        ...(p.member === undefined || p.member === null ? {} : { member: p.member }),
        name: p.name,
      })),
    );
    const key = (p: Named) => `${p.schema} ${p.at ?? ""} ${p.member ?? ""} ${p.name}`;
    expect(ADDED_PROPERTIES.map(key).toSorted()).toEqual(named.map(key).toSorted());
  });

  test("the key list table keeps v0.2.5's columns and the page's other keys", () => {
    const answer = {
      items: [{ id: "k1", name: "laptop", created_at: "2026-06-03", follows_owner: false, cannot_reach: ["CRM"], current: true }],
      next_cursor: "c2",
    };
    const human = shown("/api/keys", "GET", answer);
    expect(human).toEqual({ items: [{ id: "k1", name: "laptop", created_at: "2026-06-03" }], next_cursor: "c2" });
    expect(render(human as never, "Human")).toBe("CREATED_AT  ID  NAME\n2026-06-03  k1  laptop\nmore: --cursor c2");
    // The answer itself is untouched: --json prints it whole.
    expect(answer.items[0]).toHaveProperty("current", true);
  });

  test("a property added through a referenced schema, or an allOf member, is left out too", () => {
    expect(shown("/api/v1/tasks", "GET", { items: [{ id: "t1", title: "Ship", assignee_ids: ["a"] }] })).toEqual({ items: [{ id: "t1", title: "Ship" }] });
    expect(shown("/api/v1/docs/pages/{id}", "GET", { id: "p1", title: "Plan", labels: ["x"], content: "# Plan" })).toEqual({
      id: "p1",
      title: "Plan",
      content: "# Plan",
    });
  });

  test("a task lists every assignee in its assignee column; one assignee or none prints as v0.2.5 did", () => {
    const tasks = {
      items: [
        { id: "t1", title: "Ship", assignee_id: "ada", assignee_ids: ["ada", "bo", "cy"] },
        { id: "t2", title: "Test", assignee_id: "ada", assignee_ids: ["ada"] },
        { id: "t3", title: "Plan", assignee_id: null, assignee_ids: [] },
      ],
    };
    const human = shown("/api/v1/tasks", "GET", tasks);
    expect(human).toEqual({
      items: [
        { id: "t1", title: "Ship", assignee_id: "ada, bo, cy" },
        { id: "t2", title: "Test", assignee_id: "ada" },
        { id: "t3", title: "Plan", assignee_id: null },
      ],
    });
    const v025 = { items: [{ id: "t2", title: "Test", assignee_id: "ada" }, { id: "t3", title: "Plan", assignee_id: null }] };
    const table = render(human as never, "Human").split("\n");
    expect(table[0]).toBe("ASSIGNEE_ID  ID  TITLE");
    expect(table[1]).toBe("ada, bo, cy  t1  Ship");
    // The single and unassigned rows are v0.2.5's rows, cell for cell.
    expect(table.slice(2).map((row) => row.split(/\s+/).filter(Boolean))).toEqual(
      render(v025 as never, "Human").split("\n").slice(1).map((row) => row.split(/\s+/).filter(Boolean)),
    );
    // A table of single-assignee tasks is v0.2.5's table, byte for byte.
    expect(render(shown("/api/v1/tasks", "GET", { items: [tasks.items[1]] }) as never, "Human")).toBe(render({ items: [v025.items[0]] } as never, "Human"));
  });

  test("a v0.2.5 property of the same name elsewhere, and answers without a schema, stay as they are", () => {
    expect(shown("/api/v1/server/update", "GET", { current: "0.3.0" })).toEqual({ current: "0.3.0" });
    expect(shown("/api/keys/{id}", "DELETE", null)).toBeNull();
    expect(shown("/api/nowhere", "GET", { current: true })).toEqual({ current: true });
  });
});
