// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { deserializeQuery, OmzError } from "../../core/index.ts";

const { TemplateFileQuerySchema, templateNumber } = await import("./templates.ts");

describe("templates", () => {
  test("a template id that is no number names no template", () => {
    expect(templateNumber("42")).toBe(42);
    for (const bad of ["x", "0", "-3", ""]) {
      let caught: unknown;
      try {
        templateNumber(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OmzError);
      expect((caught as OmzError).body().error.message).toBe("template not found");
    }
  });

  test("the file query defaults to the PDF", () => {
    expect(deserializeQuery("", TemplateFileQuerySchema)).toEqual({});
    expect(deserializeQuery("encoding=base64&other=x", TemplateFileQuerySchema)).toEqual({ encoding: "base64" });
    expect(() => deserializeQuery("encoding=zip", TemplateFileQuerySchema)).toThrow();
  });
});
