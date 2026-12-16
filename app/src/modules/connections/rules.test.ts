import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { validate } from "../../ui";
import { MAX_DESCRIPTION_BYTES, MAX_NAME_BYTES, MAX_REASON_BYTES, MAX_SLUG_BYTES, baseUrlProblem, connectionRules } from "./rules";

const source = (file: string) => readFileSync(new URL(`../../../../crates/omz-connections/src/${file}`, import.meta.url), "utf8");

describe("Connections rules follow the server", () => {
  it("uses the limits of validation.rs and api.rs", () => {
    const validation = source("validation.rs");
    expect(validation).toContain(`input.name.len() > ${MAX_NAME_BYTES}`);
    expect(validation).toContain(`input.slug.len() > ${MAX_SLUG_BYTES}`);
    expect(validation).toContain(`description.len() > ${MAX_DESCRIPTION_BYTES}`);
    expect(source("api.rs")).toContain(`input.reason.len() > ${MAX_REASON_BYTES}`);
  });

  it("takes the base URLs validate_base_url takes", () => {
    expect(baseUrlProblem("https://service.example/v1")).toBeNull();
    expect(baseUrlProblem("ftp://service.example")).not.toBeNull();
    expect(baseUrlProblem("https://user:pw@service.example")).not.toBeNull();
    expect(baseUrlProblem("https://service.example/?a=1")).not.toBeNull();
    expect(baseUrlProblem("https://service.example/#top")).not.toBeNull();
  });

  it("asks for the header or query name only for those kinds", () => {
    const values = { name: "Files", slug: "files", description: "", base_url: "https://files.example", auth_kind: "header" as const, auth_parameter: "", secret: "", people: [], groups: [] };
    expect(validate(values, connectionRules, { auth_parameter: "Header name" })).toEqual({ auth_parameter: "Header name is required." });
    expect(validate({ ...values, auth_kind: "query" }, connectionRules, { auth_parameter: "Query parameter" })).toEqual({ auth_parameter: "Query parameter is required." });
    expect(validate({ ...values, auth_kind: "bearer" }, connectionRules)).toEqual({});
    expect(validate({ ...values, auth_parameter: "X-Key" }, connectionRules)).toEqual({});
    expect(validate({ ...values, auth_parameter: "X Key" }, connectionRules)).toHaveProperty("auth_parameter");
    expect(validate({ ...values, auth_kind: "query", auth_parameter: "api key" }, connectionRules)).toEqual({});
    expect(validate({ ...values, auth_parameter: "X-Key", name: "é".repeat(101) }, connectionRules)).toHaveProperty("name");
  });
});
