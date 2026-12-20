// Request-body JSON parsing follows serde_json for the Rust structs.
// A decimal number or an integer above 2^53 fails where a string or struct is expected (422).
// A numeric enum value is a syntax error (400), not a data error.
// Statuses and codes match axum 0.8.9 and serde_json 1.0.157; message text is not asserted.
// Connections stores no JSON, so request bodies are its only JSON inputs.

import { expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { spec } from "./index.ts";

const BIG = "12345678901234567890";
const UUID = "01937c4e-5a6b-7c8d-9e0f-a1b2c3d4e5f6";
const HINT = "Check the request against the API reference.";

async function post(path: string, body: string): Promise<[number, unknown]> {
  const admin = Actor.user({ id: UUID, email: "admin@example.test", roles: ["admin"] });
  const app = router(testState([spec()], { authenticator: fixedAuthenticator(admin) }));
  const response = await app.request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  const { error } = (await response.json()) as {
    error: { code: string; message: string; hint: string; fields?: Record<string, unknown> };
  };
  expect(typeof error.message).toBe("string");
  return [response.status, { code: error.code, hint: error.hint, fields: Object.keys(error.fields ?? {}).toSorted() }];
}

/** A data error: the JSON parsed but does not fit the struct (422 `invalid_body`, no `error.fields`). */
function data(): [number, unknown] {
  return [422, { code: "invalid_body", hint: HINT, fields: [] }];
}

/** A syntax error: serde_json refused the JSON itself (400 `bad_request`, no `error.fields`). */
function syntax(): [number, unknown] {
  return [400, { code: "bad_request", hint: HINT, fields: [] }];
}

/** Got past the extractor to the (missing) database. */
function accepted(): [number, unknown] {
  return [503, expect.objectContaining({ code: "not_ready" })];
}

const CONNECTION = '{"name":"CRM","slug":"crm","description":"d","base_url":"https://crm.example.com","auth_kind":"bearer",';

function grant(kind: string): string {
  return `{"connection_slug":"crm","target_kind":${kind},"target_id":"${UUID}","level":"read"}`;
}

test("bodies_with_numbers_fail_as_serde_failed", async () => {
  expect(await post("/api/v1/connections", `${CONNECTION}"auth_parameter":null}`)).toEqual(accepted());
  expect(await post("/api/v1/connections", `${CONNECTION}"auth_parameter":1.0}`)).toEqual(data());
  expect(await post("/api/v1/connections", `${CONNECTION}"auth_parameter":${BIG}}`)).toEqual(data());
  expect(await post("/api/v1/connections", "1.0")).toEqual(data());
  expect(await post("/api/v1/connections", BIG)).toEqual(data());
});

test("enums_from_numbers_are_syntax_errors", async () => {
  expect(await post("/api/v1/connections/grants", grant('"person"'))).toEqual(accepted());
  expect(await post("/api/v1/connections/grants", grant('{"person":null}'))).toEqual(accepted());
  expect(await post("/api/v1/connections/grants", grant("1.0"))).toEqual(syntax());
  expect(await post("/api/v1/connections/grants", grant(BIG))).toEqual(syntax());
});

test("structs_may_come_as_arrays_of_their_fields", async () => {
  expect(await post("/api/v1/connections", '["CRM","crm","d","https://crm.example.com","bearer",null]')).toEqual(accepted());
});
