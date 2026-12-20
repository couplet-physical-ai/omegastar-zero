// The server's rejection texts reach a person at a terminal in plain words; the API and MCP keep them as they are.

import { describe, expect, test } from "bun:test";

import { ApiError, plainMessage } from "./errors.ts";

const body = (rest: string) => `Failed to deserialize the JSON body into the target type: ${rest}`;

describe("server rejections in plain words", () => {
  test("a body that does not fit names the field and what to do", () => {
    expect(plainMessage(body("missing field `name` at line 1 column 2"))).toBe("--data lacks the field `name`, which this command needs");
    expect(plainMessage(body("extra: unknown field `extra`, expected one of `team_id`, `key_id` at line 1 column 371"))).toBe(
      "--data has a field `extra` this command does not take; it takes `team_id`, `key_id`",
    );
    expect(plainMessage(body("items[0].x: unknown field `x`, expected `a` at line 1 column 3"))).toBe(
      "`items[0]` in --data has a field `x` this command does not take; it takes `a`",
    );
    expect(plainMessage(body("environment: unknown variant `staging`, expected `sandbox` or `production` at line 1 column 105"))).toBe(
      "`environment` in --data is `staging`, which is not allowed; use one of `sandbox`, `production`",
    );
    expect(plainMessage(body('amount: invalid type: string "x", expected f64 at line 1 column 10'))).toBe('`amount` in --data must be a number, not string "x"');
    expect(plainMessage(body("invalid type: integer `3`, expected a string at line 1 column 1"))).toBe("--data must be text, not integer `3`");
    expect(plainMessage(body("something new at line 1 column 1"))).toBe("--data does not fit this command: something new");
  });

  test("bad JSON, a bad id in the path and a bad query option", () => {
    expect(plainMessage("Failed to parse the request body as JSON: expected value at line 1 column 1")).toBe("--data is not valid JSON: expected value");
    expect(
      plainMessage("Invalid URL: Cannot parse `id` with value `abc`: UUID parsing failed: invalid character: expected an optional prefix of `urn:uuid:`"),
    ).toBe("`abc` is not a valid id: it must be an id such as 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    expect(plainMessage("Failed to deserialize query string: limit: invalid digit found in string")).toBe(
      "the option --limit does not fit this command: invalid digit found in string",
    );
  });

  test("the error line uses them; status, code, hint and any other message stay as they are", () => {
    const refused = new ApiError(422, "invalid_body", body("missing field `name` at line 1 column 2"), "Check the request against the API reference.");
    expect(refused.display()).toBe(
      "422 invalid_body: --data lacks the field `name`, which this command needs\nhint: Check the request against the API reference.",
    );
    expect(refused.message).toBe(body("missing field `name` at line 1 column 2"));
    expect(new ApiError(404, "not_found", "person not found", "").display()).toBe("404 not_found: person not found");
  });
});
