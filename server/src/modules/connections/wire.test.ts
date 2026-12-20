// Tests server responses before handlers run, including route matching, 405 `Allow` headers, and JSON rejections.
// Refusals match v0.2.5 with axum 0.8.9, serde_json 1.0.157, and serde_urlencoded 0.7.1 on the same structs.
// Assertions cover status, error code, and hint. Message text is not asserted, and refusals have no `error.fields`.
// Accepted bodies and queries reach the unavailable database and return 503 `not_ready`, proving extraction succeeded.

import { describe, expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { cacheGroupsForTest } from "./access.ts";
import { spec } from "./index.ts";

const ADMIN_ID = "01937c4e-5a6b-7c8d-9e0f-a1b2c3d4e5f6";
const UUID = "01937c4e-5a6b-7c8d-9e0f-a1b2c3d4e5f7";
const HINT = "Check the request against the API reference.";

const ADMIN = Actor.user({ id: ADMIN_ID, email: "admin@example.test", roles: ["admin"] });

function app(actor: Actor) {
  return router(testState([spec()], { authenticator: fixedAuthenticator(actor) }));
}

async function send(method: string, path: string, body?: string, actor: Actor = ADMIN): Promise<Response> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = body;
    init.headers = { "content-type": "application/json" };
  }
  return app(actor).request(`http://localhost${path}`, init);
}

type ErrorBody = { error: { code: string; message: string; hint: string; fields?: Record<string, unknown> } };

/** Returns the status, error code, hint, and sorted `error.fields` keys. */
async function rejection(response: Response): Promise<[number, unknown]> {
  const { error } = (await response.json()) as ErrorBody;
  expect(typeof error.message).toBe("string");
  return [response.status, { code: error.code, hint: error.hint, fields: Object.keys(error.fields ?? {}).toSorted() }];
}

/** A refusal: 422 `invalid_body` for a body that does not fit the struct, 400 `bad_request` otherwise. */
function rejected(status: number, fields: string[] = []): [number, unknown] {
  const code = status === 422 ? "invalid_body" : "bad_request";
  return [status, { code, hint: HINT, fields }];
}

/** The body got through the extractor: the handler went on to the database. */
async function accepted(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_ready");
}

const CONNECTION = '{"name":"CRM","slug":"crm","description":"d","base_url":"https://crm.example.com"';

describe("connections wire", () => {
  test("allow_headers_come_from_the_core_router", async () => {
    const cases: [string, string, string][] = [
      ["DELETE", "/api/v1/connections", "GET,HEAD,POST"],
      ["PATCH", "/api/v1/connections/requests", "GET,HEAD,POST"],
      ["PUT", "/api/v1/connections/grants", "GET,HEAD,POST"],
      ["POST", "/api/v1/connections/my-access", "GET,HEAD"],
      ["DELETE", "/api/v1/connections/call-log", "GET,HEAD"],
      ["GET", `/api/v1/connections/requests/${UUID}/approve`, "POST"],
      ["GET", `/api/v1/connections/requests/${UUID}/deny`, "POST"],
      ["GET", `/api/v1/connections/requests/${UUID}`, "DELETE"],
      ["POST", `/api/v1/connections/grants/${UUID}`, "DELETE"],
      ["POST", "/api/v1/connections/crm", "GET,HEAD,PUT,DELETE"],
      ["GET", "/api/v1/connections/crm/secret", "PUT"],
      ["POST", "/api/v1/connections/crm/approvers", "GET,HEAD,PUT"],
      ["GET", "/api/v1/connections/crm/proxy-call", "POST"],
      // matchit picks `requests/{id}` over `{slug}/secret`; its method router has no PUT.
      ["PUT", "/api/v1/connections/requests/secret", "DELETE"],
    ];
    for (const [method, path, allow] of cases) {
      const response = await send(method, path);
      expect([method, path, response.status, response.headers.get("allow"), await response.text()]).toEqual([
        method,
        path,
        405,
        allow,
        "",
      ]);
    }
    // The proxy routes take every method (`any`).
    for (const method of ["PATCH", "OPTIONS", "DELETE"]) {
      expect((await send(method, "/api/v1/connections/crm/proxy")).status).toBe(503);
      expect((await send(method, "/api/v1/connections/crm/proxy/a/b")).status).toBe(503);
    }
  });

  test("proxy_paths_with_invalid_utf8_are_rejected", async () => {
    expect(await rejection(await send("GET", "/api/v1/connections/%FF/proxy"))).toEqual(rejected(400));
    expect(await rejection(await send("GET", "/api/v1/connections/crm/proxy/a/%FF"))).toEqual(rejected(400));
    expect(await rejection(await send("POST", "/api/v1/connections/%FF/proxy-call", "{}"))).toEqual(rejected(400));
  });

  test("repeated_query_keys_are_duplicate_fields", async () => {
    expect(await rejection(await send("GET", "/api/v1/connections/requests?status=pending&status=denied"))).toEqual(rejected(400));
    await cacheGroupsForTest(ADMIN_ID, []);
    expect(await rejection(await send("GET", "/api/v1/connections/grants?connection_slug=a&connection_slug=b"))).toEqual(rejected(400));
  });

  test("query_options_may_be_absent", async () => {
    await accepted(await send("GET", "/api/v1/connections/requests"));
    await accepted(await send("GET", "/api/v1/connections/requests?status=pending"));
    await cacheGroupsForTest(ADMIN_ID, []);
    await accepted(await send("GET", "/api/v1/connections/grants"));
    await accepted(await send("GET", "/api/v1/connections/grants?connection_slug=crm"));
  });

  test("connection_input_requires_fields_and_takes_a_null_option", async () => {
    const missing = `${CONNECTION},"auth_parameter":null}`;
    expect(await rejection(await send("POST", "/api/v1/connections", missing))).toEqual(rejected(422));
    expect(await rejection(await send("PUT", "/api/v1/connections/crm", missing))).toEqual(rejected(422));
    expect(await rejection(await send("POST", "/api/v1/connections", '{"name":null}'))).toEqual(rejected(422));
    expect(await rejection(await send("POST", "/api/v1/connections", `${CONNECTION},"auth_kind":"oauth"}`))).toEqual(rejected(422));
    await accepted(await send("POST", "/api/v1/connections", `${CONNECTION},"auth_kind":"bearer","auth_parameter":null}`));
    await accepted(await send("POST", "/api/v1/connections", `${CONNECTION},"auth_kind":"bearer"}`));
    await accepted(await send("PUT", "/api/v1/connections/crm", `${CONNECTION},"auth_kind":"none","auth_parameter":null}`));
  });

  test("secret_input_requires_the_secret", async () => {
    expect(await rejection(await send("PUT", "/api/v1/connections/crm/secret", "{}"))).toEqual(rejected(422));
    expect(await rejection(await send("PUT", "/api/v1/connections/crm/secret", '{"secret":null}'))).toEqual(rejected(422));
    await accepted(await send("PUT", "/api/v1/connections/crm/secret", '{"secret":"s"}'));
  });

  test("approver_set_requires_both_lists", async () => {
    expect(await rejection(await send("PUT", "/api/v1/connections/crm/approvers", '{"people":[]}'))).toEqual(rejected(422));
    expect(
      await rejection(await send("PUT", "/api/v1/connections/crm/approvers", '{"people":["nope"],"groups":[]}')),
    ).toEqual(rejected(422));
    await accepted(await send("PUT", "/api/v1/connections/crm/approvers", `{"people":["${UUID}"],"groups":[]}`));
  });

  test("request_input_requires_fields", async () => {
    expect(await rejection(await send("POST", "/api/v1/connections/requests", '{"connection_slug":"crm","level":"read"}'))).toEqual(rejected(422));
    expect(
      await rejection(
        await send("POST", "/api/v1/connections/requests", '{"connection_slug":"crm","level":"admin","reason":"r"}'),
      ),
    ).toEqual(rejected(422));
    await accepted(await send("POST", "/api/v1/connections/requests", '{"connection_slug":"crm","level":"read","reason":"r"}'));
  });

  test("approval_input_options_may_be_null_or_absent", async () => {
    const approve = `/api/v1/connections/requests/${UUID}/approve`;
    await accepted(await send("POST", approve, '{"level":null,"expires_at":null}'));
    await accepted(await send("POST", approve, "{}"));
    await accepted(await send("POST", approve, '{"level":"write","expires_at":"2026-12-19T10:00:00.123456789+02:00"}'));
    expect(await rejection(await send("POST", approve, '{"level":"admin"}'))).toEqual(rejected(422));
    expect(await rejection(await send("POST", approve, '{"expires_at":"soon"}'))).toEqual(rejected(422));
  });

  test("grant_input_requires_fields_and_takes_a_null_expiry", async () => {
    const grant = (rest: string) => `{"connection_slug":"crm","target_kind":"person","target_id":"${UUID}"${rest}}`;
    expect(await rejection(await send("POST", "/api/v1/connections/grants", grant(',"expires_at":null')))).toEqual(rejected(422));
    expect(
      await rejection(
        await send(
          "POST",
          "/api/v1/connections/grants",
          `{"connection_slug":"crm","target_kind":"team","target_id":"${UUID}","level":"read"}`,
        ),
      ),
    ).toEqual(rejected(422));
    expect(
      await rejection(
        await send("POST", "/api/v1/connections/grants", '{"connection_slug":"crm","target_kind":"person","target_id":"x","level":"read"}'),
      ),
    ).toEqual(rejected(422));
    await accepted(await send("POST", "/api/v1/connections/grants", grant(',"level":"read","expires_at":null')));
    await accepted(await send("POST", "/api/v1/connections/grants", grant(',"level":"read"')));
    // chrono's lenient parser and `Uuid` in any case, as serde read them.
    await accepted(
      await send(
        "POST",
        "/api/v1/connections/grants",
        `{"connection_slug":"crm","target_kind":"person","target_id":"${UUID.toUpperCase()}","level":"read","expires_at":"2026-12-19 10:00:00+02:00"}`,
      ),
    );
  });

  test("proxy_call_input_requires_fields_and_takes_null_options", async () => {
    const call = "/api/v1/connections/crm/proxy-call";
    expect(await rejection(await send("POST", call, '{"method":"GET","query":null,"body":null,"content_type":null}'))).toEqual(rejected(422));
    await accepted(await send("POST", call, '{"method":"GET","path":"/x","query":null,"body":null,"content_type":null}'));
    await accepted(await send("POST", call, '{"method":"GET","path":"/x"}'));
  });

  // axum ran Path, Query, and Json extractors before handler checks.
  // Invalid request data therefore takes precedence over a missing permission.
  test("extraction_errors_come_before_permission_checks", async () => {
    const anonymous = Actor.anonymous();
    const reader = Actor.user({ id: UUID, email: "reader@example.test", roles: [] });
    expect(await rejection(await send("POST", "/api/v1/connections", "{}", reader))).toEqual(rejected(422));
    expect(await rejection(await send("PUT", "/api/v1/connections/crm/secret", "{}", anonymous))).toEqual(rejected(422));
    expect(await rejection(await send("PUT", "/api/v1/connections/crm/approvers", '{"people":[]}', reader))).toEqual(rejected(422));
    expect(await rejection(await send("GET", "/api/v1/connections/requests?status=a&status=b", undefined, anonymous))).toEqual(rejected(400));
    expect(await rejection(await send("POST", "/api/v1/connections/requests/nope/deny", undefined, anonymous))).toEqual(rejected(400));
    // Path before Json: a bad id wins over a bad body (a body that is JSON but not the struct alone is a 422).
    expect(await rejection(await send("POST", "/api/v1/connections/requests/nope/approve", "[", anonymous))).toEqual(rejected(400));
    expect(await rejection(await send("POST", `/api/v1/connections/requests/${UUID}/approve`, '{"level":"admin"}', anonymous))).toEqual(
      rejected(422),
    );
    expect(await rejection(await send("POST", "/api/v1/connections/requests/nope/approve", '{"level":"admin"}', anonymous))).toEqual(
      rejected(400),
    );
    // The permission check runs once the request is well formed.
    expect((await send("POST", "/api/v1/connections", `${CONNECTION},"auth_kind":"bearer"}`, reader)).status).toBe(403);
    expect((await send("PUT", "/api/v1/connections/crm/secret", '{"secret":"s"}', anonymous)).status).toBe(401);
  });
});
