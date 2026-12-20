import { describe, expect, test } from "bun:test";

import { Actor, type OpenApi } from "../../core/index.ts";
import { ADDED_SINCE_V025, expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { PATH as HOOK_PATH } from "./hooks.ts";
import { ID, spec } from "./index.ts";
import { PATH as LIVE_PATH } from "./live.ts";

const ASSIGNEES_PATH = "/api/v1/tasks/items/{task}/assignees/{person}";

/** Routes that are not operations: the engine's signed webhook and the app's event stream. */
const NOT_OPERATIONS = [`POST ${HOOK_PATH}`, `GET ${LIVE_PATH}`];

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** `METHOD /path/:param` of every operation in the document. */
function operations(doc: { paths: Record<string, Record<string, unknown>> }): string[] {
  const out: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of Object.keys(item)) {
      if (!METHODS.includes(method)) continue;
      out.push(`${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`);
    }
  }
  return out.toSorted();
}

/** A refusal by an extractor pins the status and the error code, never the wording of the reader behind it. */
const REJECTED_CODE = "bad_request";

const as = (actor: Actor) => moduleApp(testState([spec()], { authenticator: fixedAuthenticator(actor) }));

const body = (text: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: text,
});

const status = async (actor: Actor, uri: string, init: RequestInit = {}) => {
  const answer = await as(actor).request(uri, init);
  return [uri, answer.status, ((await answer.json()) as { error: { code: string } }).error.code];
};

describe("tasks module", () => {
  test("the spec names the module", () => {
    const made = spec();
    expect([made.id, made.name, made.defaultEnabled]).toEqual([ID, "Tasks", false]);
    expect(made.migrations).not.toBeNull();
  });

  // v0.3.0 adds several assignees: `assignee_ids` on tasks and task writes, and one route to add or remove one
  // person (`ADDED_SINCE_V025`). Without exactly those, the fragment is v0.2.5's byte for byte.
  test("openapi fragment: v0.2.5's and the assignee additions only", () => {
    expectOpenApiMatchesGolden(spec());
    const doc = spec().openapi() as OpenApi & {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, { properties: Record<string, unknown>; required?: string[] }> };
    };
    const added = doc.paths[ASSIGNEES_PATH] as Record<string, { operationId: string }>;
    expect(Object.entries(added).map(([method, op]) => [method, op.operationId])).toEqual([
      ["put", "tasks.assignee_add"],
      ["delete", "tasks.assignee_remove"],
    ]);
    expect(ADDED_SINCE_V025.tasks?.paths).toEqual([ASSIGNEES_PATH]);
    const schemas = doc.components.schemas;
    for (const name of ["Task", "NewTask", "TaskPatch"]) {
      expect(schemas[name]?.properties.assignee_ids, name).toBeDefined();
    }
    // On a task the list is always there; on a write it may be left out.
    expect(schemas.Task?.required?.at(-1)).toBe("assignee_ids");
    expect(schemas.NewTask?.required).toEqual(["title"]);
  });

  test("every operation has a route and every route an operation", () => {
    const app = spec().routes(testState([spec()]));
    const routes = [...new Set(app.routes.map((route) => `${route.method} ${route.path}`))].toSorted();
    const documented = operations(spec().openapi() as never);
    expect(routes.filter((route) => !NOT_OPERATIONS.includes(route))).toEqual(documented);
    for (const route of NOT_OPERATIONS) expect(routes).toContain(route);
    expect(routes.every((route) => route.split(" ")[1]?.startsWith("/api/v1/tasks/"))).toBe(true);
  });

  test("an anonymous call gets the contract's 401 body", async () => {
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const app = moduleApp(state);
    for (const path of ["/api/v1/tasks/workspaces", "/api/v1/tasks/mine", "/api/v1/tasks/admin/status", LIVE_PATH]) {
      const answer = await app.request(path);
      expect(answer.status, path).toBe(401);
      expect(answer.headers.get("content-type"), path).toStartWith("application/json");
      expect(await answer.json(), path).toEqual({
        error: {
          code: "unauthorized",
          message: "sign-in required",
          hint: "Sign in, or send an API key as Authorization: Bearer.",
        },
      });
    }
  });

  test("a person without a tasks role gets 403", async () => {
    const person = Actor.user({ id: "00000000-0000-0000-0000-000000000001", email: "ada@example.com", roles: [] });
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(person) }));
    const answer = await app.request("/api/v1/tasks/workspaces");
    expect(answer.status).toBe(403);
    const payload = (await answer.json()) as { error: { code: string } };
    expect(payload.error.code).toBe("forbidden");
  });

  test("the body extractor answers before the rights check, as axum's Json did", async () => {
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) }));
    const answer = await app.request("/api/v1/tasks/projects", { method: "POST", body: "{}" });
    expect(answer.status).toBe(415);
    const payload = (await answer.json()) as { error: { code: string } };
    expect(payload.error.code).toBe("unsupported_media_type");
    const unknown = await app.request("/api/v1/tasks/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Launch", key: "LAU", colour: 1 }),
    });
    expect(unknown.status).toBe(422);
    const refusal = (await unknown.json()) as { error: { code: string } };
    expect(refusal.error.code).toBe("invalid_body");
  });

  test("a repeated query key is refused as serde refuses a duplicate field", async () => {
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) }));
    for (const [uri, key] of [
      ["/api/v1/tasks/search?q=a&q=b", "q"],
      ["/api/v1/tasks/projects?workspace=a&workspace=b", "workspace"],
    ] as const) {
      const answer = await app.request(uri);
      expect(answer.status).toBe(400);
      const payload = (await answer.json()) as { error: { code: string; hint: string } };
      expect([key, payload.error.code, payload.error.hint]).toEqual([
        key,
        "bad_request",
        "Check the request against the API reference.",
      ]);
    }
  });

  test("path parameters are refused as axum's Path refuses them, per Rust type", async () => {
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) }));
    // `Path<String>`: any UTF-8 text, so only bytes that are no UTF-8 are refused, before the actor is checked.
    for (const [method, uri, key] of [
      ["GET", "/api/v1/tasks/projects/%FF", "project"],
      ["DELETE", "/api/v1/tasks/items/%FF", "task"],
      ["PATCH", "/api/v1/tasks/comments/%FF", "comment"],
      ["GET", "/api/v1/tasks/workspaces/%FF/labels", "workspace"],
    ] as const) {
      const answer = await app.request(uri, { method });
      expect([uri, key, answer.status]).toEqual([uri, key, 400]);
      expect(((await answer.json()) as { error: { code: string } }).error.code).toBe(REJECTED_CODE);
    }
    // `Path<(String, String)>`: the first parameter that is no UTF-8 is named, before the JSON body is read.
    for (const [method, uri, key] of [
      ["PATCH", "/api/v1/tasks/workspaces/w/labels/%C3%28", "label"],
      ["DELETE", "/api/v1/tasks/workspaces/%FF/labels/%FF", "workspace"],
      ["PUT", "/api/v1/tasks/items/t/labels/%FF", "label"],
      ["DELETE", "/api/v1/tasks/items/%FF/labels/l", "task"],
      ["DELETE", "/api/v1/tasks/items/t/links/%FF", "link"],
    ] as const) {
      const answer = await app.request(uri, { method });
      expect([uri, key, answer.status]).toEqual([uri, key, 400]);
      expect(((await answer.json()) as { error: { code: string } }).error.code).toBe(REJECTED_CODE);
    }
  });

  test("extractors answer in argument order before the permission check, as axum runs them", async () => {
    const nobody = Actor.user({ id: "0190b7a2-6c4e-7a00-8000-0000000000b1", email: "n@example.com", roles: [] });
    // The gate is there: well-formed requests without tasks:read / tasks:write are refused.
    expect((await status(nobody, "/api/v1/tasks/search?q=a"))[1]).toBe(403);
    expect((await status(Actor.anonymous(), "/api/v1/tasks/search?q=a"))[1]).toBe(401);
    // (Actor, Query): a bad query is 400 before the 403 / 401.
    for (const actor of [nobody, Actor.anonymous()]) {
      const [, code] = await status(actor, "/api/v1/tasks/search?q=a&limit=abc");
      expect(code).toBe(400);
    }
    // (Actor, Path, Query): the path before the query.
    expect(await status(nobody, "/api/v1/tasks/items/%FF/comments?limit=abc")).toEqual([
      "/api/v1/tasks/items/%FF/comments?limit=abc",
      400,
      REJECTED_CODE,
    ]);
    // (Actor, Path, Json): a body that does not fit is 422 before the 403, and the path before the body.
    const [, code] = await status(nobody, "/api/v1/tasks/projects/p/tasks", body("{}"));
    expect(code).toBe(422);
    expect((await status(nobody, "/api/v1/tasks/items/t/comments", body("{")))[1]).toBe(400);
    expect(await status(nobody, "/api/v1/tasks/workspaces/%FF/labels", body("{"))).toEqual([
      "/api/v1/tasks/workspaces/%FF/labels",
      400,
      REJECTED_CODE,
    ]);
    // (Actor, Json) without the content type: 415 before the 401.
    expect((await status(Actor.anonymous(), "/api/v1/tasks/projects", { method: "POST", body: "{}" }))[1]).toBe(415);
  });

  test("request bodies take a missing Option as None and need every other field", async () => {
    const { NewProjectSchema, NewTaskSchema, ProjectPatchSchema, TaskPatchSchema, NewLinkSchema, LabelPatchSchema } =
      await import("./api.ts");
    const { deserializeJsonText } = await import("../../core/index.ts");
    const read = (schema: Parameters<typeof deserializeJsonText>[1], value: unknown): unknown =>
      deserializeJsonText(JSON.stringify(value), schema);
    expect(read(NewProjectSchema, { name: "Launch", key: "LAU" })).toEqual({ name: "Launch", key: "LAU" });
    expect(read(NewProjectSchema, { name: "Launch", key: "LAU", icon: null, workspace_id: null })).toEqual({
      name: "Launch",
      key: "LAU",
    });
    expect(() => read(NewProjectSchema, { name: "Launch" })).toThrow();
    expect(read(NewTaskSchema, { title: "t" })).toEqual({ title: "t" });
    expect(() => read(NewTaskSchema, {})).toThrow();
    expect(read(ProjectPatchSchema, {})).toEqual({});
    expect(read(LabelPatchSchema, {})).toEqual({});
    expect(read(NewLinkSchema, { url: "https://example.com" })).toEqual({ url: "https://example.com" });
    // `Field<T>` with `#[serde(default)]`: left out stays out, `null` stays `null`.
    const patch = read(TaskPatchSchema, { due_date: null }) as Record<string, unknown>;
    expect(patch.assignee_id).toBeUndefined();
    expect(patch.due_date).toBeNull();
  });
});
