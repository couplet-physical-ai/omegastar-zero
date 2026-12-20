import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Hono } from "hono";

import { Actor, type AppState, deserializeJson, type OmzEnv, SerdeError, VERSION } from "../../core/index.ts";
import { spec as stubSpec, TempDb, moduleApp, testState } from "../../core/testing.ts";
import { effective, type Layout, LayoutSchema, layoutOnly, layoutValidate, type Source } from "./layout.ts";
import { spec } from "./index.ts";

function layout(pinned: string[], more: string[]): Layout {
  return { pinned: [...pinned], more: [...more] };
}

function isOk(l: Layout): boolean {
  try {
    layoutValidate(l);
    return true;
  } catch {
    return false;
  }
}

type Operation = { operationId?: string };
type PathItem = Partial<Record<"get" | "put" | "post" | "patch" | "delete", Operation>>;

/** What axum's `Json<Layout>` made of `body`: `OK <layout>`, or the rejection's status (`422` data, `400` syntax). */
function layoutAnswer(body: string | Uint8Array): string {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  try {
    const parsed = deserializeJson(bytes, LayoutSchema);
    return `OK ${JSON.stringify({ pinned: parsed.pinned, more: parsed.more })}`;
  } catch (error) {
    if (!(error instanceof SerdeError)) throw error;
    return error.kind === "data" ? "422" : "400";
  }
}

function hex(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "hex"));
}

/**
 * A Rust build recorded the results of these bodies for the server's `Json<Layout>`. It used axum 0.8.9, serde_json
 * 1.0.157 and serde_path_to_error 0.1.20. The tested type uses derived `Deserialize`.
 * Each result is the accepted layout or the refusal status. Rejection wording varies at runtime and is not compared.
 * Rows marked `v0.2.5: 422` are a mistyped element, a stray byte after a number, or a key without its value,
 * before a JSON syntax error. They now answer 400, an accepted difference listed in the release notes.
 */
const RUST_LAYOUT_BODIES: [string | Uint8Array, string][] = [
  ["{\"pinned\":[\"chat\"]}", "OK {\"pinned\":[\"chat\"],\"more\":[]}"],
  ["{\"pinned\":[\"chat\"],\"more\":null}", "422"],
  ["{\"pinned\":null}", "422"],
  ["{\"more\":[]}", "422"],
  ["{}", "422"],
  ["{\"pinned\":[],\"hidden\":[\"chat\"]}", "422"],
  ["{\"hidden\":1,\"pinned\":[]}", "422"],
  ["{\"pinned\":5,\"a\":1}", "422"],
  ["{\"pinned\":5,\"1\":2}", "422"],
  ["{\"1\":2,\"pinned\":5}", "422"],
  ["{\"pinned\":[],\"pinned\":[]}", "422"],
  ["{\"more\":[],\"more\":[]}", "422"],
  ["{\"pinned\":[1]}", "422"],
  ["{\"pinned\":[\"a\",1.0]}", "422"],
  ["{\"pinned\":[\"a\",-0]}", "422"],
  ["{\"pinned\":[\"a\",-5]}", "422"],
  ["{\"pinned\":[\"a\",18446744073709551616]}", "422"],
  ["{\"pinned\":[true]}", "422"],
  ["{\"pinned\":[null]}", "422"],
  ["{\"pinned\":[{}]}", "422"],
  ["{\"pinned\":[[]]}", "422"],
  ["{\"pinned\":\"x\"}", "422"],
  ["{\"pinned\":{}}", "422"],
  ["[]", "422"],
  ["[[\"a\"]]", "OK {\"pinned\":[\"a\"],\"more\":[]}"],
  ["[[\"a\"],[\"b\"]]", "OK {\"pinned\":[\"a\"],\"more\":[\"b\"]}"],
  ["[[\"a\"],[\"b\"],[\"c\"]]", "400"],
  ["[[\"a\"],[\"b\"],]", "400"],
  ["[[\"a\"],null]", "422"],
  ["[null]", "422"],
  ["null", "422"],
  ["5", "422"],
  ["\"x\"", "422"],
  ["true", "422"],
  ["{\"pinned\":[],\"more\":[],}", "400"],
  ["{\"pinned\":[]", "400"],
  ["{\"pinned\":[] \"more\":[]}", "400"],
  ["{\"pinned\":[\"a\\u0000\"]}", "OK {\"pinned\":[\"a\\u0000\"],\"more\":[]}"],
  ["{\"pinned\":[\"\\ud800\"]}", "400"],
  ["{\"pinned\":[1e999]}", "400"],
  ["{\"pinned\":[],\"more\":[1]}", "422"],
  [" {\"pinned\":\n  [ \"a\",\n  2 ] }", "422"],
  ["{\"pinned\":[]} x", "400"],
  ["{\"pinned\":[],\"x\":nul}", "422"],
  ["{\"x\":nul,\"pinned\":[]}", "422"],
  ["{\"pinned\":[], 5:1}", "400"],
  ["{\"pinned\":[\"a\"],\"more\":\"b\"}", "422"],
  ["{\"pinned\":[],\"more\":[],\"pinned\":[]}", "422"],
  ["{\"more\":5}", "422"],
  ["{\"\\u0070inned\":[]}", "OK {\"pinned\":[],\"more\":[]}"],
  ["{\"pinned\":[1,}", "400"], // v0.2.5: 422
  [hex("7b2270696e6e6564223a5b2261ff225d7d"), "400"],
  [hex("7b2270696e6e6564223a5b22eda080225d7d"), "400"],
  [hex("7b2270696e6e6564223a5bff5d7d"), "400"],
  ["\ufeff{\"pinned\":[]}", "400"],
  [hex("7b2278ff223a317d"), "400"],
  [hex("7b2270696e6e6564223a22c3227d"), "400"],
  [hex("7b2270696e6e6564223a5b5d2c226d6f7265223a5b22e282225d7d"), "400"],
  [hex("35ff"), "400"], // v0.2.5: 422
  [hex("7b2270696e6e6564223a5b2261225d7dff"), "400"],
  ["{\"pinned\":[]}\u0000", "400"],
  ["", "400"],
  ["   ", "400"],
  ["{\"pinned\":[\"a\\u\"]}", "400"],
  ["{\"pinned\":[\"a\\uD83D\\u0041\"]}", "400"],
  ["{\"pinned\":[\"\\uDC00\"]}", "400"],
  ["{\"p\\\"\":[]}", "422"],
  [hex("22ff22"), "400"],
  ["{\"pinned\":[],\"more\":null}", "422"],
  ["{\"x\" :1}", "422"],
  ["{\"x\"}", "400"], // v0.2.5: 422
  ["{\"pinned\" []}", "400"],
  ["{\"pinned\":[\"a\"", "400"],
  ["{\"pinned\":[\"a\",}", "400"],
  ["{\"pinned\":[\"chat\"],\"more\":[]} ", "OK {\"pinned\":[\"chat\"],\"more\":[]}"],
  ["{\"pinned\":[\"a\"],\"more\":[]}\n", "OK {\"pinned\":[\"a\"],\"more\":[]}"],
];

describe("ui", () => {
  test("operations_keep_their_ids_for_agents", () => {
    const doc = spec().openapi() as unknown as { paths: Record<string, PathItem> };
    const ids = Object.values(doc.paths)
      .flatMap((path) => [path.get, path.put, path.delete])
      .filter((operation): operation is Operation => operation !== undefined)
      .map((operation) => operation.operationId)
      .filter((id): id is string => id !== undefined)
      .toSorted();
    expect(ids).toEqual([
      "ui.sidebar_default_get",
      "ui.sidebar_default_put",
      "ui.sidebar_get",
      "ui.sidebar_personal_delete",
      "ui.sidebar_personal_get",
      "ui.sidebar_personal_put",
    ]);
  });

  test("the document matches the golden file and every operation has a route", async () => {
    const doc = spec().openapi() as unknown as { info: { version: string }; paths: Record<string, PathItem> };
    expect(doc.info.version).toBe(VERSION);
    doc.info.version = "<version>";
    const golden = JSON.parse(
      readFileSync(join(import.meta.dir, "../../../../tests/parity/golden/openapi-ui.json"), "utf8"),
    ) as unknown;
    expect(doc as unknown).toEqual(golden);
    // Every operation answers on its route (401 for anonymous, never 404 or 405), and other methods answer 405.
    const state = testState([spec()]);
    const app = moduleApp(state);
    const allowed = new Map<string, string[]>();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of Object.keys(item)) {
        const response = await app.request(path, { method: method.toUpperCase() });
        expect([401, 415, 503]).toContain(response.status);
        allowed.set(path, [...(allowed.get(path) ?? []), method.toUpperCase()]);
      }
    }
    expect([...allowed.keys()].toSorted()).toEqual([
      "/api/v1/ui/sidebar",
      "/api/v1/ui/sidebar/default",
      "/api/v1/ui/sidebar/personal",
    ]);
    const post = await app.request("/api/v1/ui/sidebar/personal", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET,HEAD,PUT,DELETE");
    expect(await post.text()).toBe("");
    const del = await app.request("/api/v1/ui/sidebar", { method: "DELETE" });
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("GET,HEAD");
  });

  test("without_saved_layouts_tasks_chat_and_docs_are_pinned", () => {
    expect(effective(undefined, undefined)).toEqual(["built_in", layout(["tasks", "chat", "docs"], [])] as [
      Source,
      Layout,
    ]);
    const fallback = layout(["chat"], ["docs", "tasks"]);
    expect(effective(undefined, fallback)).toEqual(["default", layout(["chat"], ["docs", "tasks"])] as [
      Source,
      Layout,
    ]);
  });

  test("the_personal_layout_wins_and_new_modules_take_the_default_place", () => {
    const fallback = layout(["chat", "proxmox"], ["docs", "erp"]);
    const own = layout(["docs", "erp"], ["chat"]);
    expect(effective(own, fallback)).toEqual(["personal", layout(["docs", "erp", "proxmox"], ["chat"])] as [
      Source,
      Layout,
    ]);
    expect(effective(own, undefined)[1]).toEqual(layout(["docs", "erp", "tasks"], ["chat"]));
  });

  test("layouts_name_each_module_once_by_id", () => {
    expect(isOk(layout(["tasks", "x-assets_2"], ["chat"]))).toBe(true);
    for (const bad of [
      layout(["chat"], ["chat"]),
      layout(["Chat"], []),
      layout([""], []),
      layout(["2fa"], []),
      layout(["a b"], []),
      layout(["a".repeat(65)], []),
    ]) {
      expect(isOk(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isOk(layout(["a".repeat(64)], []))).toBe(true);
    const many = Array.from({ length: 201 }, (_, n) => `m${n}`);
    expect(isOk(layout(many, []))).toBe(false);
    expect(isOk(layout(many.slice(0, 200), []))).toBe(true);
  });

  // The decoder matches the Rust server's `Json<Layout>` for null `more`, key order and duplicate keys.
  // It also matches numbers, invalid UTF-8, struct-as-array input and trailing characters.
  // Accepted layouts and refusal statuses are identical.
  test("layout bodies are accepted or refused as serde did", () => {
    for (const [body, answer] of RUST_LAYOUT_BODIES) {
      const shown = typeof body === "string" ? body : Buffer.from(body).toString("hex");
      expect(layoutAnswer(body), shown).toBe(answer);
    }
  });

  test("only_keeps_the_modules_asked_for", () => {
    const kept = layoutOnly(layout(["chat", "erp"], ["docs", "meet"]), (id) => id !== "erp" && id !== "meet");
    expect(kept).toEqual(layout(["chat"], ["docs"]));
  });

  test("admins_set_the_default_and_people_override_it", async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const admin = user(["admin"]);
      const ada = user(["member"]);
      const ben = user(["member"]);

      expect(await fx.sidebar(ada)).toEqual({ source: "built_in", pinned: ["tasks", "chat", "docs"], more: [] });
      const [status0, unsaved] = await fx.call(ada, "GET", "/api/v1/ui/sidebar/default");
      expect(status0).toBe(200);
      expect(unsaved.saved).toBe(false);
      expect(unsaved.pinned).toEqual(["tasks", "chat", "docs"]);

      const fallback = { pinned: ["chat", "erp", "proxmox"], more: ["docs", "tasks"] };
      const [status1, body1] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/default", fallback);
      expect(status1, JSON.stringify(body1)).toBe(403);
      const [status2, saved] = await fx.call(admin, "PUT", "/api/v1/ui/sidebar/default", fallback);
      expect(status2, JSON.stringify(saved)).toBe(200);
      expect(saved.saved).toBe(true);
      expect(typeof saved.updated_at).toBe("string");
      expect(await fx.audited()).toEqual(["ui.sidebar_default_put"]);

      // erp is off on this server, so nobody sees it; proxmox is no module here and passes through.
      expect(await fx.sidebar(ada)).toEqual({ source: "default", pinned: ["chat", "proxmox"], more: ["docs", "tasks"] });

      const own = { pinned: ["docs"], more: ["chat"] };
      const [status3, mine] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/personal", own);
      expect(status3, JSON.stringify(mine)).toBe(200);
      expect(await fx.sidebar(ada)).toEqual({
        source: "personal",
        pinned: ["docs", "proxmox"],
        more: ["chat", "tasks"],
      });
      expect((await fx.sidebar(ben)).source).toBe("default");
      const [, read] = await fx.call(ada, "GET", "/api/v1/ui/sidebar/personal");
      expect([read.saved, read.pinned, read.more]).toEqual([true, ["docs"], ["chat"]]);

      const [status4] = await fx.call(ada, "DELETE", "/api/v1/ui/sidebar/personal");
      expect(status4).toBe(204);
      expect((await fx.sidebar(ada)).source).toBe("default");
      const [, read2] = await fx.call(ada, "GET", "/api/v1/ui/sidebar/personal");
      expect(read2.saved).toBe(false);
      expect(await fx.audited()).toEqual(["ui.sidebar_default_put"]);
    } finally {
      await fx.drop();
    }
  });

  test("bad_layouts_and_strangers_are_turned_away", async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const ada = user(["member"]);
      for (const body of [
        { pinned: ["chat"], more: ["chat"] },
        { pinned: ["Chat"] },
        { pinned: [], hidden: ["chat"] },
      ]) {
        const [status, answer] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/personal", body);
        expect(status >= 400 && status < 500, `${JSON.stringify(body)}: ${JSON.stringify(answer)}`).toBe(true);
      }
      const [status, answer] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/personal", {
        pinned: ["chat"],
        more: ["chat"],
      });
      expect(status).toBe(400);
      expect(answer.error.code).toBe("invalid_sidebar");
      for (const [method, uri] of [
        ["GET", "/api/v1/ui/sidebar"],
        ["GET", "/api/v1/ui/sidebar/default"],
        ["GET", "/api/v1/ui/sidebar/personal"],
        ["DELETE", "/api/v1/ui/sidebar/personal"],
      ] as const) {
        const [s] = await fx.call(Actor.anonymous(), method, uri);
        expect(s, `${method} ${uri}`).toBe(401);
      }
      // Root on the machine has no person: it may set the default but keeps no layout of its own.
      const [s1] = await fx.call(Actor.localRoot(), "PUT", "/api/v1/ui/sidebar/default", { pinned: ["chat"] });
      expect(s1).toBe(200);
      expect(await fx.sidebar(Actor.localRoot())).toEqual({ source: "default", pinned: ["chat"], more: [] });
      const [s2] = await fx.call(Actor.localRoot(), "PUT", "/api/v1/ui/sidebar/personal", { pinned: ["chat"] });
      expect(s2).toBe(401);
    } finally {
      await fx.drop();
    }
  });

  test("errors carry the module's messages, and unreadable bodies answer 422 invalid_body", async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const ada = user(["member"]);
      // Validation messages are part of the module's contract. Bodies the schema cannot read return 422 `invalid_body`.
      // For `null`, the JSON reader supplies the message; the test checks only that one is present.
      const cases: [unknown, number, string | null][] = [
        [{ pinned: ["chat"], more: ["chat"] }, 400, "`chat` is listed twice"],
        [
          { pinned: ["Chat"] },
          400,
          "`Chat` is not a module id; ids are lowercase letters, digits, `-` and `_`",
        ],
        [
          { pinned: Array.from({ length: 201 }, (_, n) => `m${n}`) },
          400,
          "a layout names at most 200 modules",
        ],
        [{ pinned: [], hidden: ["chat"] }, 422, null],
        [{ more: [] }, 422, null],
        [{ pinned: [1] }, 422, null],
        [{ pinned: [], more: null }, 422, null],
      ];
      for (const [body, status, message] of cases) {
        const [s, answer] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/personal", body);
        expect(s, JSON.stringify(body)).toBe(status);
        if (message === null) {
          expect(typeof answer.error.message).toBe("string");
          expect(answer.error.message.length).toBeGreaterThan(0);
        } else {
          expect(answer.error.message).toBe(message);
        }
        expect(answer.error.code).toBe(status === 400 ? "invalid_sidebar" : "invalid_body");
      }
      // The body is read before the admin check, as axum ran the `Json` extractor first.
      const [s] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/default", { pinned: [], hidden: [] });
      expect(s).toBe(422);
      // A personal layout with an empty `more` round-trips, and the audit data is the layout.
      const [, saved] = await fx.call(ada, "PUT", "/api/v1/ui/sidebar/personal", { pinned: ["docs"] });
      expect(Object.keys(saved)).toEqual(["saved", "pinned", "more", "updated_at"]);
      expect(saved.more).toEqual([]);
      // chrono's `DateTime<Utc>`: `Z`, and a fraction of 3, 6 or 9 digits only when it is not zero.
      expect(saved.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.(\d{3}|\d{6}|\d{9}))?Z$/);
      await fx.call(user(["admin"]), "PUT", "/api/v1/ui/sidebar/default", { pinned: ["chat"] });
      const rows = await fx.state
        .db()
        .sql.unsafe("SELECT target, data, actor_kind FROM omz.audit_log");
      expect(rows.map((r) => [r["target"], r["data"], r["actor_kind"]])).toEqual([
        ["ui.sidebar", { pinned: ["chat"], more: [] }, "user"],
      ]);
      const owners = await fx.state.db().sql.unsafe("SELECT owner FROM omz.ui_sidebars ORDER BY owner");
      expect(owners[0]?.["owner"]).toBe("00000000-0000-0000-0000-000000000000");
    } finally {
      await fx.drop();
    }
  });

  // Overseer rule 8: axum ran `State`, `Actor` (never rejects), then `Json` last; the handler's own checks
  // (`require(ADMIN)` 403 / `person` 401, then `validate` 400, then `state.db()`) come after the body.
  test("the body is read before the caller is checked, as axum ran its extractors", async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const ada = user(["member"]);
      const anon = Actor.anonymous();
      const cases: [Actor, string, string | undefined, string | undefined, number, string][] = [
        // A member's malformed default: the `Json` extractor rejects before the admin check.
        [ada, "/api/v1/ui/sidebar/default", "{\"pinned\":[", undefined, 400, "bad_request"],
        [ada, "/api/v1/ui/sidebar/default", "{\"pinned\":[],\"hidden\":[]}", undefined, 422, "invalid_body"],
        [ada, "/api/v1/ui/sidebar/default", "{\"pinned\":[]}", "text/plain", 415, "unsupported_media_type"],
        // A member's well-formed but invalid default: 403 before `validate`.
        [ada, "/api/v1/ui/sidebar/default", "{\"pinned\":[\"Chat\"]}", undefined, 403, "forbidden"],
        // Nobody signed in: the body still goes first, then 401 before `validate`.
        [anon, "/api/v1/ui/sidebar/personal", "{\"pinned\":[],\"pinned\":[]}", undefined, 422, "invalid_body"],
        [anon, "/api/v1/ui/sidebar/personal", undefined, "text/plain", 415, "unsupported_media_type"],
        [anon, "/api/v1/ui/sidebar/personal", "{\"pinned\":[\"Chat\"]}", undefined, 401, "unauthorized"],
        [anon, "/api/v1/ui/sidebar/default", "{\"pinned\":[\"Chat\"]}", undefined, 401, "unauthorized"],
        [Actor.localRoot(), "/api/v1/ui/sidebar/personal", "{\"pinned\":[\"Chat\"]}", undefined, 401, "unauthorized"],
      ];
      for (const [actor, uri, body, contentType, status, code] of cases) {
        const [s, text] = await fx.raw(actor, "PUT", uri, body, contentType);
        expect(s, `${uri} ${body}`).toBe(status);
        expect((JSON.parse(text) as { error: { code: string } }).error.code, `${uri} ${body}`).toBe(code);
      }
      // The rejections carry a message (its wording follows the JSON reader; status and code are checked above).
      const [, duplicate] = await fx.raw(anon, "PUT", "/api/v1/ui/sidebar/personal", "{\"pinned\":[],\"pinned\":[]}");
      expect((JSON.parse(duplicate) as { error: { message: string } }).error.message).toEqual(expect.stringMatching(/./));
      const [, eof] = await fx.raw(ada, "PUT", "/api/v1/ui/sidebar/default", "{\"pinned\":[");
      expect((JSON.parse(eof) as { error: { message: string } }).error.message).toEqual(expect.stringMatching(/./));
      expect(await fx.audited()).toEqual([]);
    } finally {
      await fx.drop();
    }
  });

  test("validation comes before the database, and the database before nothing else", async () => {
    // No database attached: `state.db()` fails only after the body, the caller and the layout passed.
    const state = testState([spec()], {
      authenticator: (_state, headers) =>
        Promise.resolve(headers.get("x-admin") === "1" ? user(["admin"]) : Actor.anonymous()),
    });
    const app = moduleApp(state, [spec()]);
    const put = (body: string) =>
      app.request("/api/v1/ui/sidebar/default", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-admin": "1" },
        body,
      });
    const invalid = await put('{"pinned":["Chat"]}');
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe("invalid_sidebar");
    expect((await put('{"pinned":["chat"]}')).status).toBe(503);
    expect((await app.request("/api/v1/ui/sidebar")).status).toBe(401);
  });

  test("answers are serde's bytes: declaration order, null updated_at, the source spelling", async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const ada = user(["member"]);
      const check = async (method: string, uri: string, status: number, text: string, body?: string) => {
        const [s, answer, headers] = await fx.raw(ada, method, uri, body);
        expect(s, uri).toBe(status);
        expect(answer, uri).toBe(text);
        expect(headers.get("content-type"), uri).toBe(status === 204 ? null : "application/json");
      };
      await check("GET", "/api/v1/ui/sidebar", 200, '{"source":"built_in","pinned":["tasks","chat","docs"],"more":[]}');
      await check("GET", "/api/v1/ui/sidebar/default", 200, '{"saved":false,"pinned":["tasks","chat","docs"],"more":[],"updated_at":null}');
      await check("GET", "/api/v1/ui/sidebar/personal", 200, '{"saved":false,"pinned":[],"more":[],"updated_at":null}');
      await check("DELETE", "/api/v1/ui/sidebar/personal", 204, "");
      // The struct-as-array form serde accepts for `Layout`, with `more` defaulted.
      const [s, saved] = await fx.raw(ada, "PUT", "/api/v1/ui/sidebar/personal", '[["docs"]]');
      expect(s).toBe(200);
      expect(saved).toMatch(/^\{"saved":true,"pinned":\["docs"\],"more":\[\],"updated_at":"[^"]+"\}$/);
      await check("GET", "/api/v1/ui/sidebar", 200, '{"source":"personal","pinned":["docs","tasks","chat"],"more":[]}');
      await fx.call(user(["admin"]), "PUT", "/api/v1/ui/sidebar/default", { pinned: ["chat"] });
      const [, other] = await fx.raw(user(["member"]), "GET", "/api/v1/ui/sidebar");
      expect(other).toBe('{"source":"default","pinned":["chat"],"more":[]}');
      // GET also answers HEAD, as axum's `get` did; other methods answer 405 with axum's Allow.
      const [head] = await fx.raw(ada, "HEAD", "/api/v1/ui/sidebar");
      expect(head).toBe(200);
      const [post, , postHeaders] = await fx.raw(ada, "POST", "/api/v1/ui/sidebar/default");
      expect(post).toBe(405);
      expect(postHeaders.get("allow")).toBe("GET,HEAD,PUT");
      // A stored NULL id cannot decode into `Vec<String>`: sqlx failed the row, a 500 database error.
      await fx.state.db().sql.unsafe("UPDATE omz.ui_sidebars SET more = ARRAY[NULL]::text[]");
      const [broken, brokenText] = await fx.raw(ada, "GET", "/api/v1/ui/sidebar/default");
      expect(broken).toBe(500);
      expect((JSON.parse(brokenText) as { error: { code: string } }).error.code).toBe("database_error");
    } finally {
      await fx.drop();
    }
  });
});

/** The actor of each request travels as the index in `x-test-actor`, as the Rust tests put it in the extensions. */
class Fixture {
  private readonly actors: Actor[] = [];

  private constructor(
    readonly app: Hono<OmzEnv>,
    readonly state: AppState,
    private readonly temp: TempDb,
    actors: Actor[],
  ) {
    this.actors = actors;
  }

  static async create(): Promise<Fixture | null> {
    const temp = await TempDb.create();
    if (temp === null) return null;
    const actors: Actor[] = [];
    const specs = [spec(), stubSpec("chat", true), stubSpec("erp", false)];
    const state = testState(specs, {
      authenticator: (_state, headers) =>
        Promise.resolve(actors[Number(headers.get("x-test-actor") ?? "-1")] ?? Actor.anonymous()),
    });
    await state.attachDb(await temp.connect());
    return new Fixture(moduleApp(state, [spec()]), state, temp, actors);
  }

  async call(actor: Actor, method: string, uri: string, body?: unknown): Promise<[number, any]> {
    this.actors.push(actor);
    const response = await this.app.request(uri, {
      method,
      headers: { "content-type": "application/json", "x-test-actor": String(this.actors.length - 1) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let value: unknown = null;
    try {
      value = JSON.parse(text);
    } catch {
      value = null;
    }
    return [response.status, value];
  }

  /** One request with `body` sent as is (`content-type` defaults to JSON): status, text and headers. */
  async raw(
    actor: Actor,
    method: string,
    uri: string,
    body?: string,
    contentType = "application/json",
  ): Promise<[number, string, Headers]> {
    this.actors.push(actor);
    const response = await this.app.request(uri, {
      method,
      headers: { "content-type": contentType, "x-test-actor": String(this.actors.length - 1) },
      ...(body === undefined ? {} : { body }),
    });
    return [response.status, await response.text(), response.headers];
  }

  async sidebar(actor: Actor): Promise<any> {
    const [status, body] = await this.call(actor, "GET", "/api/v1/ui/sidebar");
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  }

  async audited(): Promise<string[]> {
    const rows = await this.state.db().sql.unsafe("SELECT action FROM omz.audit_log ORDER BY id");
    return rows.map((row) => row["action"] as string);
  }

  async drop(): Promise<void> {
    await this.state.db().close();
    await this.temp.drop();
  }
}

function user(roles: string[]): Actor {
  return Actor.user({ id: Bun.randomUUIDv7(), email: "someone@example.com", roles });
}
