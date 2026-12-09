import { describe, expect, it } from "vitest";

import { formatCell, formField, formFields, initialValues, parseForm, parseRaw, toRaw } from "./fields";
import type { Collection, FieldSchema } from "./types";

const tasks: Collection = {
  title: "Tasks",
  fields: {
    title: { type: "string", required: true, max: 10 },
    notes: { type: "text", description: "Anything else" },
    points: { type: "integer", min: 1, max: 8 },
    ratio: { type: "number" },
    done: { type: "boolean" },
    due: { type: "date", default: "$today" },
    at: { type: "datetime" },
    state: { type: "enum", values: ["open", "closed"], default: "open" },
    parent: { type: "ref", to: "collection:tasks" },
    owner: { type: "person", default: "$actor" },
    meta: { type: "object" },
    tags: { type: "array", items: { type: "string" } },
    code: { type: "string", pattern: "[A-Z]{3}" },
  },
};

describe("formFields", () => {
  it("maps every field type to its input", () => {
    const inputs = Object.fromEntries(formFields(tasks).map((f) => [f.name, f.input]));
    expect(inputs).toEqual({
      title: "text",
      notes: "textarea",
      points: "number",
      ratio: "number",
      done: "checkbox",
      due: "date",
      at: "datetime",
      state: "select",
      parent: "text",
      owner: "text",
      meta: "json",
      tags: "json",
      code: "text",
    });
  });

  it("carries labels, required, limits, options and refs", () => {
    expect(formField("title", tasks.fields.title!)).toEqual({
      name: "title",
      label: "Title",
      input: "text",
      required: true,
      maxLength: 10,
    });
    expect(formField("points", tasks.fields.points!)).toMatchObject({ step: 1, min: 1, max: 8, required: false });
    expect(formField("ratio", tasks.fields.ratio!).step).toBeUndefined();
    expect(formField("state", tasks.fields.state!).options).toEqual(["open", "closed"]);
    expect(formField("parent", tasks.fields.parent!).refTo).toBe("collection:tasks");
    expect(formField("owner", tasks.fields.owner!).refTo).toBe("person");
    expect(formField("notes", tasks.fields.notes!).help).toBe("Anything else");
    expect(formField("code", tasks.fields.code!).pattern).toBe("[A-Z]{3}");
    expect(formField("due_date", { type: "date", title: "When" }).label).toBe("When");
    expect(formField("due_date", { type: "date" }).label).toBe("Due date");
  });

  it("keeps the order of `only` and drops unknown names", () => {
    expect(formFields(tasks, ["state", "nope", "title"]).map((f) => f.name)).toEqual(["state", "title"]);
    expect(formFields(tasks, []).length).toBe(13);
  });
});

describe("initialValues", () => {
  const now = new Date(2026, 0, 5, 9, 7);

  it("fills defaults for a new record", () => {
    const v = initialValues(tasks, null, now, "0190d1c2-0000-7000-8000-000000000001");
    expect(v.due).toBe("2026-01-05");
    expect(v.state).toBe("open");
    expect(v.owner).toBe("0190d1c2-0000-7000-8000-000000000001");
    expect(v.done).toBe(false);
    expect(v.title).toBe("");
    expect(initialValues({ title: "x", fields: { at: { type: "datetime", default: "$now" } } }, null, now).at).toBe(
      "2026-01-05T09:07",
    );
    expect(initialValues(tasks, null, now).owner).toBe("");
  });

  it("reads a stored record", () => {
    const v = initialValues(tasks, { title: "A", done: true, meta: { a: 1 }, points: 3 }, now);
    expect(v).toMatchObject({ title: "A", done: true, points: "3", meta: '{\n  "a": 1\n}', due: "" });
  });

  it("shows an unreadable datetime as it is", () => {
    expect(toRaw({ type: "datetime" }, "soon")).toBe("soon");
  });
});

describe("parseForm", () => {
  const raw = {
    title: "Write",
    notes: "",
    points: "3",
    ratio: "0.5",
    done: true,
    due: "2026-01-05",
    at: "",
    state: "open",
    parent: "",
    owner: "",
    meta: '{"a":1}',
    tags: '["x"]',
    code: "ABC",
  };

  it("types every value and leaves empty fields out on create", () => {
    const { values, errors } = parseForm(tasks, raw, "create");
    expect(errors).toEqual({});
    expect(values).toEqual({
      title: "Write",
      points: 3,
      ratio: 0.5,
      done: true,
      due: "2026-01-05",
      state: "open",
      meta: { a: 1 },
      tags: ["x"],
      code: "ABC",
    });
  });

  it("clears empty fields on edit", () => {
    const { values } = parseForm(tasks, raw, "edit");
    expect(values.notes).toBeNull();
    expect(values.parent).toBeNull();
  });

  it("reports what is wrong per field", () => {
    const { errors } = parseForm(
      tasks,
      { ...raw, title: " ", points: "2.5", ratio: "x", meta: "[1]", tags: "{}", code: "abc", parent: "nope" },
      "create",
    );
    expect(errors).toEqual({
      title: "Required",
      points: "Enter a whole number",
      ratio: "Enter a number",
      meta: "Enter a JSON object",
      tags: "Enter a JSON array",
      code: "Does not match the expected format",
      parent: "Enter an id",
    });
  });

  it("limits the body to `only`", () => {
    expect(Object.keys(parseForm(tasks, raw, "create", ["title", "done"]).values)).toEqual(["title", "done"]);
  });

  it("sends an unchecked or missing boolean as false", () => {
    const { values } = parseForm({ title: "x", fields: { done: { type: "boolean" } } }, {}, "create");
    expect(values).toEqual({ done: false });
  });
});

describe("parseRaw", () => {
  it.each([
    [{ type: "integer", min: 1 }, "0", { error: "At least 1" }],
    [{ type: "integer", max: 5 }, "6", { error: "At most 5" }],
    [{ type: "integer", min: 1, max: 5 }, "5", { value: 5 }],
    [{ type: "string", max: 2 }, "abc", { error: "At most 2 characters" }],
    [{ type: "string", max: 3 }, "abc", { value: "abc" }],
    [{ type: "string", pattern: "(" }, "abc", { value: "abc" }],
    [{ type: "enum", values: ["a"] }, "b", { error: "Pick one of the options" }],
    [{ type: "date" }, "05/01/2026", { error: "Enter a date" }],
    [{ type: "datetime" }, "nope", { error: "Enter a date and time" }],
    [{ type: "datetime" }, "2026-01-05T10:00:00Z", { value: "2026-01-05T10:00:00.000Z" }],
    [{ type: "json" }, "{", { error: "Enter valid JSON" }],
    [{ type: "json" }, "null", { value: null }],
    [{ type: "object" }, "null", { error: "Enter a JSON object" }],
    [{ type: "person" }, " 0190D1C2-0000-7000-8000-000000000001 ", { value: "0190D1C2-0000-7000-8000-000000000001" }],
  ] as [FieldSchema, string, unknown][])("%j reads %s", (f, raw, out) => {
    expect(parseRaw(f, raw)).toEqual(out);
  });
});

describe("formatCell", () => {
  it("formats values for one table line", () => {
    expect(formatCell({ type: "boolean" }, true)).toBe("Yes");
    expect(formatCell({ type: "boolean" }, false)).toBe("No");
    expect(formatCell({ type: "string" }, null)).toBe("");
    expect(formatCell({ type: "string" }, "")).toBe("");
    expect(formatCell({ type: "json" }, { a: 1 })).toBe('{"a":1}');
    expect(formatCell(undefined, 4)).toBe("4");
    expect(formatCell({ type: "datetime" }, "later")).toBe("later");
    expect(formatCell({ type: "datetime" }, "2026-01-05T10:00:00Z")).toBe(new Date("2026-01-05T10:00:00Z").toLocaleString());
  });
});
