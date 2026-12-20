import { describe, expect, test } from "bun:test";

import { OmzError, uuidFromU128 } from "../../core/index.ts";

import {
  bodyDoc,
  checkFields,
  NewTemplateSchema,
  TemplateFilterSchema,
  TemplatePatchSchema,
  UseTemplateSchema,
} from "./templates.ts";

function failedFields(run: () => void): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid") {
      return Object.keys(error.fields ?? {});
    }
    throw new Error(`expected an invalid field, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected an invalid field, got ok");
}

function newTemplateOk(v: unknown): boolean {
  return NewTemplateSchema.safeParse(v).success;
}

describe("templates", () => {
  test("fields and bodies are checked", () => {
    expect(() => checkFields("x", "d".repeat(2000), "i", "general")).not.toThrow();
    expect(failedFields(() => checkFields(" ", null, null, null))).toEqual(["name"]);
    expect(failedFields(() => checkFields("n".repeat(201), null, null, null))).toEqual(["name"]);
    expect(failedFields(() => checkFields(null, "d".repeat(2001), null, null))).toEqual(["description"]);
    expect(failedFields(() => checkFields(null, null, "i".repeat(65), null))).toEqual(["icon"]);
    expect(failedFields(() => checkFields(null, null, null, "c".repeat(65)))).toEqual(["category"]);
    expect(bodyDoc(null, null)).toBeNull();
    expect(bodyDoc(null, "# T")).not.toBeNull();
    expect(bodyDoc({ type: "doc", content: [{ type: "paragraph" }] }, null)).not.toBeNull();
    expect(() => bodyDoc({}, "")).toThrow();
  });

  // TS-only: the request structs as serde reads them.
  test("template bodies follow NewTemplate, TemplatePatch and UseTemplate", () => {
    const ok = newTemplateOk;
    expect(ok({ name: "T" })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ name: null })).toBe(false);
    expect(ok({ name: "T", nope: 1 })).toBe(false);
    for (const field of [
      "id",
      "space_key",
      "description",
      "icon",
      "category",
      "content",
      "markdown",
      "from_page_id",
      "widen",
      "dry_run",
    ]) {
      expect(ok({ name: "T", [field]: null })).toBe(true);
    }
    const id = uuidFromU128(0xa1n);
    expect(NewTemplateSchema.parse({ name: "T", from_page_id: id.toUpperCase() }).from_page_id).toBe(id);
    expect(TemplatePatchSchema.safeParse({}).success).toBe(true);
    expect(TemplatePatchSchema.safeParse({ name: null, content: null }).success).toBe(true);
    expect(TemplatePatchSchema.safeParse({ slug: "x" }).success).toBe(false);
    expect(UseTemplateSchema.safeParse({}).success).toBe(false);
    expect(UseTemplateSchema.safeParse({ space_key: "eng", parent_id: null, title: null }).success).toBe(true);
    expect(UseTemplateSchema.safeParse({ space_key: "eng", extra: 1 }).success).toBe(false);
    expect(TemplateFilterSchema.parse({})).toEqual({ space: null, category: null });
    expect(TemplateFilterSchema.parse({ space: "", category: "how-to" })).toEqual({ space: "", category: "how-to" });
  });
});
