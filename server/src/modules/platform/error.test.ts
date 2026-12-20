import { describe, expect, test } from "bun:test";

import { invalidInput } from "./error.ts";

describe("error", () => {
  test("invalid_input_names_the_body_field_with_dotted_indexes", () => {
    const body = invalidInput("lines[0].qty", "must be a number").body().error;
    expect(body.code).toBe("invalid_input");
    expect(body.message).toBe("lines[0].qty: must be a number");
    expect(body.fields?.["lines.0.qty"]).toBe("must be a number");
  });
});
