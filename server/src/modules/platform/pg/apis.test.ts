//! Config APIs: specs, generated tables, records, queries, batches, documents and settings.
//! `partsSpec`, `seeded` and `pair` live in `harness.ts`.

import { describe, expect, test } from "bun:test";

import { Actor, MAX_UUID, newId, serializeOpenApi } from "../../../core/index.ts";
import { parseApiSpec } from "../apis/spec.ts";
import { dynamicOpenapi } from "../index.ts";
import { API, type App, app as platformApp, pair, partsSpec, seeded, TempDb, user, type Value, X } from "./harness.ts";

const OK = 200;
const CREATED = 201;
const NO_CONTENT = 204;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;

/// Runs `body` against a fresh database and the platform router; skips when `OMZ_TEST_DATABASE_URL` is unset.
/// The database goes even when the router cannot start or `body` throws.
async function withApp(body: (app: App) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  try {
    const platform = await platformApp(temp.url);
    try {
      await body(platform);
    } finally {
      await platform.close();
    }
  } finally {
    await temp.drop();
  }
}

/// `partsSpec` with `name` renamed to `title`, `due` removed and `color` added.
function renamedSpec(): Value {
  const spec = partsSpec();
  const fields = spec.fields;
  const title = fields.name;
  delete fields.name;
  title.from = "name";
  fields.title = title;
  delete fields.due;
  fields.color = { type: "enum", values: ["red", "blue"] };
  spec.rules.unique = [{ name: "by_name", fields: ["title"] }];
  spec.rules.immutable = ["title"];
  return spec;
}

/// A batch op that creates a part named `name`.
function create(name: string): Value {
  return { op: "create", data: { name } };
}

/// The `orders` API: a ref to `to` and one to itself.
function ordersSpec(to: string): Value {
  return { title: "Orders", fields: { part: { type: "ref", to }, parent: { type: "ref", to: "orders" } } };
}

function names(page: Value): string[] {
  const items: Value[] = page.items;
  return items.map((i) => {
    expect(typeof i.name).toBe("string");
    return i.name as string;
  });
}

/// A spec whose sequence starts at `start` and whose integer bounds lie past 2^53.
function bigSpec(start: string): string {
  return (
    `{"title":"Big","fields":{"code":{"type":"string","sequence":{"format":"N-{n}","start":${start}}},` +
    '"qty":{"type":"integer","min":-9223372036854775808,"max":9007199254740993}}}'
  );
}

describe("apis", () => {
  test("creating_an_api_makes_its_table", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const body = { slug: "parts", spec: partsSpec() };
      const [status, saved] = await app.send(admin, "POST", API, body);
      expect(status, JSON.stringify(saved)).toBe(CREATED);
      expect(saved.api.revision).toBe(1);
      const columns = await app.columns("x_parts");
      const columnNames = columns.map(([n]) => n);
      const meta = ["id", "created_at", "updated_at", "created_by", "updated_by"];
      const fields = ["code", "due", "kind", "name", "owner", "qty"];
      expect(columnNames).toEqual([...meta, ...fields]);
      expect(columns).toContainEqual(["qty", "bigint"]);
      expect(columns).toContainEqual(["due", "date"]);
      const stored = await app.get(admin, `${API}/parts`);
      const want = parseApiSpec(partsSpec());
      expect(parseApiSpec(stored.spec)).toEqual(want);
      expect(await app.actions("platform/apis/%")).toEqual(["platform.api.create"]);
    });
  });

  test("records_get_defaults_sequences_and_ids", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const body = { name: "gear", due: "2026-05-01" };
      let [status, made] = await app.send(admin, "POST", X, body);
      expect(status, JSON.stringify(made)).toBe(CREATED);
      expect(made.code).toBe("P-005");
      expect([made.qty, made.kind]).toEqual([0, "raw"]);
      const me = admin.person();
      expect([made.owner, made.created_by]).toEqual([me, me]);
      const id: string = made.id;
      expect(await app.get(admin, `${X}/${id}`)).toEqual(made);
      const chosen = newId();
      made = await app.ok(admin, "POST", X, { id: chosen, name: "cog" });
      expect(made.id).toBe(chosen);
      const again = { id: chosen, name: "axle" };
      expect(await app.refusal(admin, "POST", X, again)).toEqual(pair(CONFLICT, "conflict"));
      const v4 = { id: MAX_UUID, name: "axle" };
      expect(await app.refusal(admin, "POST", X, v4)).toEqual(pair(BAD_REQUEST, "invalid_id"));
      const bad = await app.status(admin, "GET", `${X}/not-a-uuid`);
      expect(bad).toBe(BAD_REQUEST);
    });
  });

  test("rules_refuse_bad_writes_and_good_ones_are_audited", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const [status, dup] = await app.send(admin, "POST", X, { name: "bolt" });
      expect([status, dup.error.code]).toEqual([CONFLICT, "conflict"]);
      expect(dup.error.message, JSON.stringify(dup)).toContain("by_name");
      const posts: [Value, [number, string]][] = [
        [{ name: "x", qty: -1 }, pair(BAD_REQUEST, "invalid_input")],
        [{ name: "x", kind: "made" }, pair(CONFLICT, "invalid_transition")],
      ];
      for (const [body, refused] of posts) {
        expect(await app.refusal(admin, "POST", X, body)).toEqual(refused);
      }
      const made = await app.ok(admin, "POST", X, { name: "gear" });
      const id: string = made.id;
      const uri = `${X}/${id}`;
      const moved = await app.ok(admin, "PATCH", uri, { kind: "made", qty: 2 });
      expect([moved.kind, moved.qty]).toEqual(["made", 2]);
      const patches: [Value, string][] = [
        [{ kind: "raw" }, "invalid_transition"],
        [{ name: "screw" }, "immutable"],
        [{ code: "P-9" }, "immutable"],
      ];
      for (const [body, code] of patches) {
        expect(await app.refusal(admin, "PATCH", uri, body)).toEqual(pair(CONFLICT, code));
      }
      const actions = await app.actions(`x/parts/${id}`);
      expect(actions).toEqual(["x.parts.create", "x.parts.update"]);
      expect(await app.status(admin, "DELETE", uri)).toBe(NO_CONTENT);
      expect(await app.status(admin, "GET", uri)).toBe(NOT_FOUND);
      expect((await app.actions(`x/parts/${id}`)).length).toBe(3);
    });
  });

  test("lists_filter_sort_search_and_page", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const cases: [string, string[]][] = [
        ["", ["bolt cap", "washer", "nut", "bolt"]],
        ["?sort=qty", ["nut", "bolt", "bolt cap", "washer"]],
        ["?qty=7", ["washer"]],
        ["?q=BOLT&sort=-qty", ["bolt cap", "bolt"]],
      ];
      for (const [query, want] of cases) {
        expect(names(await app.get(admin, `${X}${query}`)), query).toEqual(want);
      }
      const seen: string[] = [];
      let uri = `${X}?sort=-qty&limit=1`;
      for (;;) {
        const page = await app.get(admin, uri);
        seen.push(...names(page));
        const cursor = page.next_cursor;
        if (typeof cursor !== "string") break;
        uri = `${X}?sort=-qty&limit=1&cursor=${cursor}`;
      }
      expect(seen).toEqual(["washer", "bolt cap", "bolt", "nut"]);
      expect(await app.status(admin, "GET", `${X}?qty=many`)).toBe(BAD_REQUEST);
    });
  });

  test("queries_combine_conditions", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const query = `${X}/_query`;
      const cases: [Value, string[]][] = [
        [
          [
            { field: "qty", op: "gte", value: 3 },
            { field: "name", op: "in", value: ["bolt", "washer", "nut"] },
          ],
          ["bolt", "washer"],
        ],
        [
          [
            { field: "name", op: "starts_with", value: "w" },
            { field: "due", op: "is_null" },
          ],
          ["washer"],
        ],
        [
          [
            { field: "name", op: "contains", value: "OLT" },
            { field: "qty", op: "lt", value: 5 },
          ],
          ["bolt"],
        ],
        [
          [
            { field: "qty", op: "ne", value: 1 },
            { field: "kind", op: "eq", value: "raw" },
          ],
          ["bolt", "bolt cap", "washer"],
        ],
      ];
      for (const [conditions, want] of cases) {
        const body = { where: conditions, sort: "name" };
        expect(names(await app.ok(admin, "POST", query, body)), JSON.stringify(conditions)).toEqual(want);
      }
      const unknown = { where: [{ field: "nope", op: "eq", value: 1 }] };
      const [status, bad] = await app.send(admin, "POST", query, unknown);
      expect(status).toBe(BAD_REQUEST);
      expect(bad.error.message).toBe("where[0].field: is not a field of this API");
    });
  });

  test("batches_are_all_or_nothing", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const nut = (await app.get(admin, `${X}?qty=1`)).items[0].id;
      const batch = `${X}/_batch`;
      const body = {
        note: "restock",
        ops: [
          { op: "create", ref: "new", data: { name: "pin", qty: 9 } },
          { op: "update", id: nut, expect: { qty: 1, due: null }, patch: { qty: 2 } },
          { op: "delete", id: "$ref:new" },
        ],
      };
      const result = await app.ok(admin, "POST", batch, body);
      const results: Value[] = result.results;
      const ops = results.map((r) => r.op);
      expect(ops).toEqual(["create", "update", "delete"]);
      expect([results[1].item.qty, results[2].item]).toEqual([2, null]);
      const failing = {
        ops: [
          { op: "create", data: { name: "rivet" } },
          { op: "update", id: nut, expect: { qty: 1 }, patch: { qty: 3 } },
        ],
      };
      const [status, error] = await app.send(admin, "POST", batch, failing);
      expect([status, error.error.code]).toEqual([CONFLICT, "precondition_failed"]);
      expect((error.error.message as string).startsWith("ops[1]: "), JSON.stringify(error)).toBe(true);
      const all = await app.get(admin, X);
      expect(names(all)).toEqual(["bolt cap", "washer", "nut", "bolt"]);
      const empty = await app.status(admin, "POST", batch, { ops: [] });
      expect(empty).toBe(BAD_REQUEST);
      expect(await app.actions("x/parts")).toEqual(["x.parts.batch"]);
    });
  });

  test("unsafe_or_stale_spec_saves_are_refused", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const uri = `${API}/parts`;
      let [status, refused] = await app.send(admin, "PUT", uri, { spec: renamedSpec() });
      expect(status).toBe(BAD_REQUEST);
      let message: string = refused.error.message;
      expect(message, JSON.stringify(refused)).toContain("fields.due: was removed");
      const stale = { spec: renamedSpec(), drop: ["due"], revision: 7 };
      expect(await app.refusal(admin, "PUT", uri, stale)).toEqual(pair(CONFLICT, "stale_revision"));
      const dup = partsSpec();
      dup.rules.unique = [{ name: "by_kind", fields: ["kind"] }];
      [status, refused] = await app.send(admin, "PUT", uri, { spec: dup });
      expect(status).toBe(BAD_REQUEST);
      message = refused.error.message;
      expect(message.startsWith("rules.unique.by_kind"), JSON.stringify(refused)).toBe(true);
      const missing = { spec: partsSpec() };
      expect(await app.status(admin, "PUT", `${API}/nope`, missing)).toBe(NOT_FOUND);
    });
  });

  test("renames_drops_and_adds_migrate_the_table_and_keep_records", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const body = { spec: renamedSpec(), drop: ["due"], revision: 1, note: "rename" };
      const saved = await app.ok(admin, "PUT", `${API}/parts`, body);
      expect(saved.api.revision).toBe(2);
      const changes: Value[] = saved.changes;
      const ops = changes.map((c) => c.op);
      expect(ops).toEqual(["rename_column", "drop_column", "add_column"]);
      const columns = (await app.columns("x_parts")).map(([n]) => n);
      expect(columns.includes("title") && columns.includes("color")).toBe(true);
      expect(!columns.includes("name") && !columns.includes("due")).toBe(true);
      const kept = await app.get(admin, `${X}?sort=title`);
      const titles = (kept.items as Value[]).map((i) => i.title as string);
      expect(titles).toEqual(["bolt", "bolt cap", "nut", "washer"]);
      expect(await app.status(admin, "POST", X, { title: "bolt" })).toBe(CONFLICT);
      const made = await app.ok(admin, "POST", X, { title: "gear", color: "red" });
      expect(made.code).toBe("P-005");
      const revisions = await app.get(admin, `${API}/parts/revisions?limit=1`);
      expect([revisions.items[0].revision, revisions.items[0].note]).toEqual([2, "rename"]);
      const cursor: string = revisions.next_cursor;
      expect(typeof cursor).toBe("string");
      const rest = await app.get(admin, `${API}/parts/revisions?cursor=${cursor}`);
      expect(rest.items[0].revision).toBe(1);
      expect(rest.next_cursor).toBeNull();
    });
  });

  test("documents_follow_the_spec", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      // The live document is made once and kept until an API changes.
      const before = serializeOpenApi(await dynamicOpenapi(app.state));
      expect(serializeOpenApi(await dynamicOpenapi(app.state))).toBe(before);
      expect(before).toContain('"name"');
      const body = { spec: renamedSpec(), drop: ["due"] };
      await app.ok(admin, "PUT", `${API}/parts`, body);
      expect(serializeOpenApi(await dynamicOpenapi(app.state))).not.toBe(before);
      const doc = await app.get(admin, `${API}/parts/openapi.json`);
      const item = doc.components.schemas.XParts.properties;
      expect(item.color.enum).toEqual(["red", "blue"]);
      expect(item.name === undefined && item.title !== undefined).toBe(true);
      let dynamic: Value = JSON.parse(JSON.stringify(await dynamicOpenapi(app.state)));
      expect(dynamic.paths[X].get.operationId).toBe("x.parts.list");
      const color = dynamic.components.schemas.XParts.properties.color;
      expect(typeof color === "object" && color !== null && !Array.isArray(color)).toBe(true);
      const [status, ts] = await app.send(admin, "GET", `${API}/parts/types.ts`);
      expect(status).toBe(OK);
      expect(typeof ts).toBe("string");
      expect(ts as string, String(ts)).toContain('color: "red" | "blue" | null;');
      await app.ok(admin, "DELETE", `${API}/parts`);
      dynamic = JSON.parse(JSON.stringify(await dynamicOpenapi(app.state)));
      expect(dynamic.paths?.[X]).toBeUndefined();
    });
  });

  test("record_permissions_come_from_x_roles", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const reader = user(["x.parts:read"]);
      expect(names(await app.get(reader, X)).length).toBe(4);
      expect((await app.get(reader, `${API}/parts`)).slug).toBe("parts");
      await app.get(reader, `${API}/parts/openapi.json`);
      const cases: [Actor, string, string, number][] = [
        [reader, "POST", X, FORBIDDEN],
        [reader, "GET", API, FORBIDDEN],
        [reader, "GET", `${API}/parts/revisions`, FORBIDDEN],
        [Actor.anonymous(), "GET", X, UNAUTHORIZED],
        [user(["x.other:read"]), "GET", `${API}/parts/types.ts`, FORBIDDEN],
        [user(["platform:write"]), "DELETE", `${API}/parts?mode=purge`, FORBIDDEN],
        [user(["platform:read"]), "DELETE", `${API}/parts`, FORBIDDEN],
      ];
      for (const [who, method, uri, status] of cases) {
        const body = method === "POST" ? { name: "x" } : null;
        expect(await app.status(who, method, uri, body), `${method} ${uri}`).toBe(status);
      }
    });
  });

  test("archive_hides_restore_returns_and_purge_drops", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const writer = user(["platform:write", "x.parts:read"]);
      const uri = `${API}/parts`;
      expect(await app.status(writer, "DELETE", uri)).toBe(NO_CONTENT);
      expect(await app.status(writer, "GET", X)).toBe(NOT_FOUND);
      expect((await app.get(admin, API)).items[0].status).toBe("archived");
      const restored = await app.ok(admin, "PUT", uri, { spec: partsSpec() });
      expect(restored.api.status).toBe("live");
      expect(names(await app.get(writer, X)).length).toBe(4);
      const purge = `${uri}?mode=purge`;
      expect(await app.status(admin, "DELETE", purge)).toBe(NO_CONTENT);
      expect(await app.columns("x_parts")).toEqual([]);
      expect(await app.status(admin, "GET", uri)).toBe(NOT_FOUND);
      expect(await app.status(admin, "DELETE", uri)).toBe(NOT_FOUND);
      const actions = await app.actions("platform/apis/%");
      expect(actions).toEqual(["platform.api.create", "platform.api.archive", "platform.api.update", "platform.api.purge"]);
    });
  });

  test("validate_reports_issues_and_planned_changes", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const validate = `${API}/_validate`;
      const ok = await app.ok(admin, "POST", validate, { slug: "parts", spec: partsSpec() });
      expect([ok.ok, ok.changes[0].op]).toEqual([true, "create_table"]);
      const spec = { title: "T", fields: { a: { type: "ref", to: "nope" } } };
      const bad = await app.ok(admin, "POST", validate, { slug: "Bad", spec });
      expect(bad.ok).toBe(false);
      const paths = (bad.issues as Value[]).map((i) => i.path as string);
      expect(paths).toEqual(["slug", "fields.a"]);
      const unparsed = await app.ok(admin, "POST", validate, { slug: "x", spec: { title: 1 } });
      expect([unparsed.ok, unparsed.issues[0].path]).toEqual([false, "spec"]);
      const reader = user(["platform:read"]);
      const denied = await app.status(reader, "POST", validate, { slug: "x", spec: {} });
      expect(denied).toBe(FORBIDDEN);
    });
  });

  test("creates_refuse_bad_slugs_specs_bodies_and_duplicates", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const badSlug = { slug: "Bad", spec: partsSpec() };
      expect(await app.refusal(admin, "POST", API, badSlug)).toEqual(pair(BAD_REQUEST, "invalid_spec"));
      const badSpec = { slug: "x", spec: { title: "T", fields: {} } };
      expect(await app.refusal(admin, "POST", API, badSpec)).toEqual(pair(BAD_REQUEST, "invalid_spec"));
      await app.ok(admin, "POST", API, { slug: "parts", spec: partsSpec() });
      const twice = { slug: "parts", spec: partsSpec() };
      expect(await app.refusal(admin, "POST", API, twice)).toEqual(pair(CONFLICT, "api_exists"));
      const unshaped = { slug: "x" };
      expect(await app.refusal(admin, "POST", API, unshaped)).toEqual(pair(BAD_REQUEST, "invalid_body"));
    });
  });

  test("settings_are_typed_and_reset_to_defaults", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const member = user(["member"]);
      const key = "/api/v1/platform/settings/apis.max_batch_ops";
      const all = await app.get(member, "/api/v1/platform/settings");
      const keys = (all.items as Value[]).map((s) => s.key as string);
      expect(keys).toEqual([
        "workspace.name",
        "layout.home",
        "apis.max_batch_ops",
        "plugins.url_hosts",
        "plugins.max_bundle_mb",
        "docs.blob_store",
      ]);
      const set = await app.ok(admin, "PUT", key, { value: 2 });
      expect([set.value, set.default]).toEqual([2, 100]);
      expect(await app.status(member, "PUT", key, { value: 3 })).toBe(FORBIDDEN);
      expect(await app.status(member, "DELETE", key)).toBe(FORBIDDEN);
      expect(await app.status(Actor.anonymous(), "GET", key)).toBe(UNAUTHORIZED);
      for (const value of ["many", 0, null]) {
        const status = await app.status(admin, "PUT", key, { value });
        expect(status, JSON.stringify(value)).toBe(BAD_REQUEST);
      }
      const missing = await app.status(admin, "GET", "/api/v1/platform/settings/nope");
      expect(missing).toBe(NOT_FOUND);
      await seeded(app, admin);
      const ops = { ops: [create("a"), create("b"), create("c")] };
      const batch = `${X}/_batch`;
      expect(await app.status(admin, "POST", batch, structuredClone(ops))).toBe(BAD_REQUEST);
      expect((await app.ok(admin, "DELETE", key)).value).toBe(100);
      await app.ok(admin, "POST", batch, ops);
      expect((await app.get(member, key)).value).toBe(100);
      expect(await app.actions("platform/settings/%")).toEqual(["platform.settings.set", "platform.settings.reset"]);
    });
  });

  test("refs_may_name_this_api_or_another_live_one", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const made = await app.ok(admin, "POST", API, { slug: "orders", spec: ordersSpec("parts") });
      expect(made.api.revision).toBe(1);
      const bolt = (await app.get(admin, `${X}?q=bolt&sort=qty`)).items[0].id;
      const order = await app.ok(admin, "POST", "/api/v1/x/orders", { part: bolt });
      const child = { part: bolt, parent: order.id };
      await app.ok(admin, "POST", "/api/v1/x/orders", child);
      const stray = { part: newId() };
      const refused = await app.refusal(admin, "POST", "/api/v1/x/orders", stray);
      expect(refused).toEqual(pair(BAD_REQUEST, "invalid_input"));
      const [status, error] = await app.send(admin, "POST", API, { slug: "lost", spec: ordersSpec("nope") });
      expect([status, error.error.message]).toEqual([
        BAD_REQUEST,
        "spec: fields.part: to: no config API has the slug nope",
      ]);
      expect(await app.status(admin, "DELETE", `${API}/parts`)).toBe(NO_CONTENT);
      const late = { slug: "late", spec: ordersSpec("parts") };
      expect(await app.refusal(admin, "POST", API, late)).toEqual(pair(BAD_REQUEST, "invalid_spec"));
      const purge = `${API}/parts?mode=purge`;
      expect(await app.status(admin, "DELETE", purge)).toBe(NO_CONTENT);
      const gone = { part: bolt };
      expect(await app.refusal(admin, "POST", "/api/v1/x/orders", gone)).toEqual(pair(BAD_REQUEST, "invalid_input"));
    });
  });

  test("each_setting_is_stored_apart_and_caps_batches", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      await app.ok(admin, "PUT", "/api/v1/platform/settings/apis.max_batch_ops", { value: 2 });
      const workspace = await app.get(admin, "/api/v1/platform/settings/workspace.name");
      expect(workspace.value).toBe("Omegastar Zero");
      const stored = await app.state.db().pool().unsafe("SELECT key, value FROM omz.settings ORDER BY key");
      expect(stored.map((r) => [r["key"], r["value"]])).toEqual([["platform.apis.max_batch_ops", 2]]);
      const batch = `${X}/_batch`;
      await app.ok(admin, "POST", batch, { ops: [create("a"), create("b")] });
      const three = { ops: [create("c"), create("d"), create("e")] };
      const [status, error] = await app.send(admin, "POST", batch, three);
      expect([status, error.error.message]).toEqual([BAD_REQUEST, "ops: must hold 1-2 ops"]);
    });
  });

  test("queries_page_with_a_cursor_and_refuse_json_sorts", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      await seeded(app, admin);
      const query = `${X}/_query`;
      const first = await app.ok(admin, "POST", query, { where: [], sort: "qty", limit: 3 });
      expect(names(first)).toEqual(["nut", "bolt", "bolt cap"]);
      const cursor: string = first.next_cursor;
      expect(typeof cursor).toBe("string");
      const rest = await app.ok(admin, "POST", query, { where: [], sort: "qty", cursor });
      expect([names(rest), rest.next_cursor]).toEqual([["washer"], null]);
      const spec = {
        title: "Notes",
        fields: { body: { type: "text" }, data: { type: "json" }, tags: { type: "array", items: { type: "string" } } },
      };
      await app.ok(admin, "POST", API, { slug: "notes", spec });
      for (const sort of ["data", "-tags", "nope"]) {
        const body = { where: [], sort };
        const refused = await app.refusal(admin, "POST", "/api/v1/x/notes/_query", body);
        expect(refused, sort).toEqual(pair(BAD_REQUEST, "invalid_input"));
      }
      await app.ok(admin, "POST", "/api/v1/x/notes/_query", { where: [], sort: "-body" });
    });
  });

  test("the_docs_blob_store_takes_pg_or_fs", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const store = "/api/v1/platform/settings/docs.blob_store";
      const fs = await app.ok(admin, "PUT", store, { value: "fs" });
      expect([fs.value, fs.default]).toEqual(["fs", "pg"]);
      const s3 = await app.status(admin, "PUT", store, { value: "s3" });
      expect(s3).toBe(BAD_REQUEST);
      const stored = await app.state
        .db()
        .pool()
        .unsafe("SELECT value FROM omz.settings WHERE key = $1", ["platform.docs.blob_store"]);
      expect(stored[0]?.["value"]).toBe("fs");
    });
  });

  // The Rust suite does not cover large revisions and sequence numbers.
  // Rust keeps `ApiUpdate.revision`, stored revisions, the revisions cursor and sequence numbers exact as `i64`s.
  // This test checks values past 2^53 and confirms that responses write them as plain integers.
  test("revisions_and_sequences_past_2_53_stay_exact", async () => {
    await withApp(async (app) => {
      const admin = user(["admin"]);
      const pool = app.state.db().pool();
      const text = async (method: string, uri: string, body: string | null = null): Promise<[number, string]> => {
        const sent = body === null ? null : (["application/json", new TextEncoder().encode(body)] as [string, Uint8Array]);
        const [status, , bytes] = await app.raw(admin, method, uri, sent);
        return [status, new TextDecoder().decode(bytes)];
      };
      const [made, madeText] = await text("POST", API, `{"slug":"big","spec":${bigSpec("9007199254740993")}}`);
      expect(made, madeText).toBe(CREATED);
      expect(madeText).toContain('"sequence":{"format":"N-{n}","pad":0,"start":9007199254740993}');
      expect(madeText).toContain('"min":-9223372036854775808,"max":9007199254740993');
      const first = await text("POST", "/api/v1/x/big", '{"qty":9007199254740993}');
      expect(first[0], first[1]).toBe(CREATED);
      expect(first[1]).toContain('"code":"N-9007199254740993"');
      expect(first[1]).toContain('"qty":9007199254740993');
      expect((await text("POST", "/api/v1/x/big", "{}"))[1]).toContain('"code":"N-9007199254740994"');
      expect((await text("POST", "/api/v1/x/big", '{"qty":9007199254740994}'))[0]).toBe(BAD_REQUEST);

      await pool.unsafe("UPDATE omz.platform_apis SET revision = 9007199254740992 WHERE slug = 'big'");
      const stale = await text("PUT", `${API}/big`, `{"spec":${bigSpec("9007199254740993")},"revision":9007199254740993}`);
      expect(stale[0]).toBe(CONFLICT);
      expect(JSON.parse(stale[1]).error.message).toBe("the API is at revision 9007199254740992, not 9007199254740993");
      const saved = await text("PUT", `${API}/big`, `{"spec":${bigSpec("9007199254740993")},"revision":9007199254740992}`);
      expect(saved[0], saved[1]).toBe(OK);
      expect(saved[1]).toContain('"slug":"big","status":"live","revision":9007199254740993,');
      expect((await text("GET", `${API}/big`))[1]).toContain('"revision":9007199254740993,');
      const tooBig = await text("PUT", `${API}/big`, `{"spec":${bigSpec("1")},"revision":9223372036854775808}`);
      expect(tooBig[0]).toBe(BAD_REQUEST);
      const tooBigError = JSON.parse(tooBig[1]).error as { code: string; fields?: Record<string, string> };
      expect(tooBigError.code).toBe("invalid_body");
      expect(Object.keys(tooBigError.fields ?? {})).toEqual([]);

      const [, page] = await text("GET", `${API}/big/revisions?limit=1`);
      const first1 = JSON.parse(page);
      expect(page).toContain('"items":[{"revision":9007199254740993,');
      expect(Buffer.from(first1.next_cursor, "base64url").toString("utf8")).toBe("9007199254740993");
      const [, rest] = await text("GET", `${API}/big/revisions?limit=1&cursor=${first1.next_cursor}`);
      expect(rest).toContain('"items":[{"revision":1,');
      const exact = Buffer.from("9007199254740992").toString("base64url");
      const [, below] = await text("GET", `${API}/big/revisions?cursor=${exact}`);
      expect(below).toContain('"items":[{"revision":1,');
      const audited = await pool.unsafe(
        "SELECT data->>'revision' AS revision FROM omz.audit_log WHERE action = 'platform.api.update'",
      );
      expect(audited.map((r) => r["revision"])).toEqual(["9007199254740993"]);
    });
  });
});
