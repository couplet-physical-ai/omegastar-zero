// `params.rs` has no Rust tests. These compare query and JSON parsing with `serde_urlencoded` and `serde_json` behavior.

import { describe, expect, test } from "bun:test";

import { deserializeJsonText, deserializeQuery } from "../../core/index.ts";
import {
  PageQuerySchema,
  ProjectsQuerySchema,
  SearchQuerySchema,
  TasksQuerySchema,
  pageQueryList,
  sortOrderEngine,
  taskSortEngine,
} from "./params.ts";

/** Whether `query` is refused: `true` when the schema throws, `false` when it reads. */
function refused(query: string, schema: Parameters<typeof deserializeQuery>[1] = PageQuerySchema): boolean {
  try {
    deserializeQuery(query, schema);
    return false;
  } catch {
    return true;
  }
}

const read = (text: string): boolean => {
  try {
    deserializeJsonText(text, PageQuerySchema);
    return false;
  } catch {
    return true;
  }
};

describe("params", () => {
  test("pages read limit and cursor", () => {
    expect(deserializeQuery("", PageQuerySchema)).toEqual({});
    const query = deserializeQuery("limit=%2B20&cursor=", PageQuerySchema);
    expect(query).toEqual({ limit: 20, cursor: "" });
    expect(pageQueryList(query)).toEqual({ limit: 20, cursor: "" });
    expect(pageQueryList({})).toEqual({ limit: null, cursor: null });
    expect(refused("limit=")).toBe(true);
    expect(refused("limit=-1")).toBe(true);
    expect(refused("limit=1.5")).toBe(true);
    expect(refused("limit=x")).toBe(true);
    expect(refused("limit=4294967296")).toBe(true);
    expect(refused("limit=1&limit=2")).toBe(true);
    expect(deserializeQuery("limit=4294967295", PageQuerySchema).limit).toBe(4_294_967_295);
  });

  test("projects read archived as a bool", () => {
    expect(deserializeQuery("archived=true&workspace=w", ProjectsQuerySchema)).toEqual({
      workspace: "w",
      archived: true,
    });
    expect(deserializeQuery("archived=false", ProjectsQuerySchema).archived).toBe(false);
    expect(refused("archived=1", ProjectsQuerySchema)).toBe(true);
  });

  test("task lists read their filters and sort", () => {
    const query = deserializeQuery(
      "status=done&priority=high&assignee_id=00000000-0000-0000-0000-000000000B0B&due_before=2027-02-01" +
        "&sort=due_date&order=desc&limit=500&ignored=yes",
      TasksQuerySchema,
    );
    expect(query).toEqual({
      status: "done",
      priority: "high",
      assignee_id: "00000000-0000-0000-0000-000000000b0b",
      due_before: "2027-02-01",
      sort: "due_date",
      order: "desc",
      limit: 500,
    });
    expect(refused("priority=asap", TasksQuerySchema)).toBe(true);
    expect(refused("sort=dueDate", TasksQuerySchema)).toBe(true);
    expect(refused("order=up", TasksQuerySchema)).toBe(true);
    expect(refused("assignee_id=bob", TasksQuerySchema)).toBe(true);
    expect(taskSortEngine("created_at")).toBe("createdAt");
    expect(taskSortEngine("due_date")).toBe("dueDate");
    expect(sortOrderEngine("asc")).toBe("asc");
  });

  test("search needs q", () => {
    expect(refused("", SearchQuerySchema)).toBe(true);
    expect(refused("q=a&q=b", SearchQuerySchema)).toBe(true);
    expect(deserializeQuery("q=", SearchQuerySchema)).toEqual({ q: "" });
  });

  test("a limit read as JSON: whole floats are refused, big integers out of range", () => {
    expect(deserializeJsonText('{"limit": 20}', PageQuerySchema).limit).toBe(20);
    expect(read('{"limit": 1.0}')).toBe(true);
    expect(read('{"limit": 18446744073709551615}')).toBe(true);
    expect(read('{"limit": -1}')).toBe(true);
    expect(read('{"limit": 1.5}')).toBe(true);
  });
});

describe("query schemas with their OpenAPI descriptions", () => {
  test("still take a left-out or empty Option as None and read every field as before", () => {
    expect(deserializeQuery("", PageQuerySchema)).toEqual({});
    expect(deserializeQuery("limit=5&cursor=c", PageQuerySchema)).toEqual({ limit: 5, cursor: "c" });
    expect(deserializeQuery("", ProjectsQuerySchema)).toEqual({});
    expect(deserializeQuery("workspace=w&archived=true&limit=2", ProjectsQuerySchema)).toEqual({
      workspace: "w",
      archived: true,
      limit: 2,
    });
    expect(deserializeQuery("", TasksQuerySchema)).toEqual({});
    expect(
      deserializeQuery(
        "status=to-do&priority=high&assignee_id=0190B7A2-6C4E-7A00-8000-0000000000B1&sort=due_date&order=desc&limit=3",
        TasksQuerySchema,
      ),
    ).toEqual({
      status: "to-do",
      priority: "high",
      assignee_id: "0190b7a2-6c4e-7a00-8000-0000000000b1",
      sort: "due_date",
      order: "desc",
      limit: 3,
    });
    expect(deserializeQuery("q=x", SearchQuerySchema)).toEqual({ q: "x" });
    expect(() => deserializeQuery("", SearchQuerySchema)).toThrow();
    expect(() => deserializeQuery("priority=soon", TasksQuerySchema)).toThrow();
    expect(() => deserializeQuery("sort=size", TasksQuerySchema)).toThrow();
  });

  test("still read an explicit null on an Option as None in JSON", () => {
    expect(deserializeJsonText('{"priority":null,"sort":null,"order":null,"limit":null}', TasksQuerySchema)).toEqual(
      {},
    );
    expect(deserializeJsonText('{"workspace":null,"archived":null}', ProjectsQuerySchema)).toEqual({});
  });
});
