//! The base layout, org / audience / person overlays and the resolved layout per caller.

import { describe, expect, test } from "bun:test";

import { Actor, newId } from "../../../core/index.ts";
import {
  ada,
  adaKey,
  type App,
  app as newApp,
  pair,
  partsSpec,
  seeded,
  TempDb,
  user,
  type Value,
} from "./harness.ts";

const LAYOUT = "/api/v1/platform/layout";
const BASE = "/api/v1/platform/layout/base";
const OVERLAYS = "/api/v1/platform/layout/overlays";
const ME = "/api/v1/platform/layout/me";

function base(): Value {
  return {
    spaces: [
      {
        id: "ops",
        title: "Ops",
        nav: [
          { id: "tasks", page: "tasks" },
          { id: "board", page: "board" },
        ],
      },
      { id: "sales", title: "Sales" },
    ],
    pages: {
      tasks: {
        id: "tasks",
        title: "Tasks",
        sections: [{ id: "list", component: "os.table", props: { api: "parts", fields: ["name", "qty"] } }],
      },
      board: { id: "board", title: "Board" },
    },
  };
}

function overlay(scope: string, priority: number, audience: Value, ops: Value): Value {
  return { name: "An overlay", scope, priority, audience, ops };
}

function ids(list: Value): string[] {
  return (list as Value[]).map((n) => {
    expect(typeof n.id).toBe("string");
    return n.id as string;
  });
}

async function withBase(app: App, admin: Actor): Promise<void> {
  await seeded(app, admin);
  await app.ok(admin, "PUT", BASE, base());
}

/** `Value::pointer_mut(pointer)` set to `value`; the pointer must exist. */
function setPointer(target: Value, pointer: string, value: Value): void {
  const parts = pointer.split("/").slice(1);
  const last = parts.pop() as string;
  let at = target;
  for (const part of parts) at = Array.isArray(at) ? at[Number(part)] : at[part];
  if (at === undefined || (Array.isArray(at) ? at[Number(last)] : at[last]) === undefined) {
    throw new Error(`no value at ${pointer}`);
  }
  if (Array.isArray(at)) at[Number(last)] = value;
  else at[last] = value;
}

/** `base()` with the value at `pointer` replaced. */
function broken(pointer: string, value: Value): Value {
  const layout = base();
  setPointer(layout, pointer, value);
  return layout;
}

/** An op adding the nav entry `id` first in `space:ops`. */
function add(id: string): Value {
  return [{ op: "add", parent: "space:ops", node: { id, label: id, page: "tasks" }, index: 0 }];
}

function nav(value: Value): string[] {
  return ids(value.spaces[0].nav);
}

async function putOverlay(app: App, admin: Actor, slug: string, body: Value): Promise<Value> {
  return app.ok(admin, "PUT", `${OVERLAYS}/${slug}`, body);
}

function none(): Value {
  return {};
}

/** A locked org overlay hiding sales, an audience overlay adding a nav entry for builders, and a disabled one. */
async function overlaysForReach(app: App, admin: Actor): Promise<void> {
  await withBase(app, admin);
  const policy = { name: "Policy", scope: "org", locked: true, ops: [{ op: "hide", target: "space:sales" }] };
  await putOverlay(app, admin, "policy", policy);
  const parts = [{ op: "add", parent: "space:ops", node: { id: "parts", label: "Parts", page: "tasks" }, index: 0 }];
  await putOverlay(app, admin, "builders", overlay("audience", 0, { roles: ["builder"] }, parts));
  const off = { name: "Off", scope: "org", enabled: false, ops: [{ op: "hide", target: "space:ops" }] };
  await putOverlay(app, admin, "off", off);
}

/** An op adding the page `id` with a table of the `parts` API. */
function page(id: string, title: string): Value {
  const table = { id: "t", component: "os.table", props: { api: "parts", fields: ["name"] } };
  return { op: "add", parent: "page", node: { id, title, sections: [table] } };
}

/** An org overlay named `name`. */
function box(name: string, ops: Value[]): Value {
  return { name, scope: "org", ops };
}

function myOps(): Value {
  return {
    ops: [
      { op: "show", target: "space:sales" },
      { op: "hide", target: "space:ops/nav:board" },
    ],
  };
}

async function finish(app: App, temp: TempDb): Promise<void> {
  await app.close();
  await temp.drop();
}

describe("layout", () => {
  test("the_base_round_trips_and_its_views_name_real_apis", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    const member = user(["member"]);
    const empty = await app.get(member, BASE);
    expect([empty.schema, empty.base, empty.spaces]).toEqual(["omegastar-layout/1", "empty", []]);
    await seeded(app, admin);
    const saved = await app.ok(admin, "PUT", BASE, base());
    const head = [saved.schema, saved.revision, saved.base];
    expect(head).toEqual(["omegastar-layout/1", "1", "stored-1"]);
    expect(saved.pages.tasks.sections[0].props.fields).toEqual(["name", "qty"]);
    const warned = base();
    warned.schema = "other/9";
    warned.warnings = [{ overlay: "x", op: 0, code: "kind_mismatch", target: "space" }];
    const again = await app.ok(admin, "PUT", BASE, warned);
    expect([again.warnings, again.schema]).toEqual([[], head[0]]);
    expect(await app.get(member, BASE)).toEqual(again);
    expect(again.base).toEqual("stored-2");
    expect(await app.status(member, "PUT", BASE, base())).toBe(403);
    expect(await app.status(Actor.anonymous(), "GET", BASE, null)).toBe(401);
    expect(await app.actions("platform/layout/%")).toEqual(["platform.layout.base", "platform.layout.base"]);
    await finish(app, temp);
  });

  test("bases_with_bad_ids_or_views_are_refused", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await seeded(app, admin);
    const cases: [Value, string][] = [
      [
        broken("/pages/tasks/sections/0/props/api", "nope"),
        "pages.tasks.sections[0].props.api: must name a live config API",
      ],
      [
        broken("/pages/tasks/sections/0/props/fields", ["nope"]),
        "pages.tasks.sections[0].props.fields: must list fields of the API",
      ],
      [
        broken("/pages/tasks/sections/0/props/fields", [1]),
        "pages.tasks.sections[0].props.fields: must list fields of the API",
      ],
      [broken("/spaces/0/nav/1/id", "Board"), "spaces[0].nav[1].id: must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$"],
    ];
    for (const [layout, message] of cases) {
      const [status, error] = await app.send(admin, "PUT", BASE, layout);
      expect([status, error.error.message]).toEqual([400, message]);
    }
    const global = { global: [{ id: "x", children: [{ id: "Y" }] }] };
    const [, error] = await app.send(admin, "PUT", BASE, global);
    expect(error.error.message).toEqual("global[0].children[0].id: must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$");
    expect((await app.get(admin, BASE)).base).toEqual("empty");
    await finish(app, temp);
  });

  test("overlays_are_saved_and_listed_in_order", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    const hide = [{ op: "hide", target: "space:sales" }];
    const first = await putOverlay(app, admin, "policy", overlay("org", 5, none(), hide));
    expect([first.revision, first.enabled, first.locked]).toEqual([1, true, false]);
    const second = await putOverlay(app, admin, "policy", overlay("org", 0, none(), hide));
    expect([second.revision, second.ops]).toEqual([2, hide]);
    const builders = { roles: ["builder"] };
    for (const [slug, scope, priority] of [
      ["team-b", "audience", 0],
      ["team-a", "audience", 2],
      ["defaults", "org", 1],
    ] as const) {
      await putOverlay(app, admin, slug, overlay(scope, priority, builders, []));
    }
    const reader = user(["platform:read"]);
    const listed = await app.get(reader, OVERLAYS);
    expect(listed.next_cursor).toBeNull();
    const slugs = (listed.items as Value[]).map((o) => o.slug as string);
    expect(slugs).toEqual(["policy", "defaults", "team-b", "team-a"]);
    expect((await app.get(reader, `${OVERLAYS}/team-a`)).audience.roles).toEqual(["builder"]);
    expect(await app.status(user(["member"]), "GET", OVERLAYS, null)).toBe(403);
    expect(await app.status(admin, "DELETE", `${OVERLAYS}/team-a`, null)).toBe(204);
    expect(await app.status(admin, "DELETE", `${OVERLAYS}/team-a`, null)).toBe(404);
    expect(await app.status(admin, "GET", `${OVERLAYS}/team-a`, null)).toBe(404);
    expect(await app.status(reader, "DELETE", `${OVERLAYS}/team-b`, null)).toBe(403);
    const actions = await app.actions("platform/layout/overlays/%");
    expect(actions.filter((a) => a === "platform.layout.overlay_put").length).toBe(5);
    expect(actions.at(-1)).toBe("platform.layout.overlay_delete");
    await finish(app, temp);
  });

  test("bad_overlays_are_refused", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    const empty: Value = [];
    const badView = [
      { op: "add", parent: "page:tasks", node: { id: "t", component: "os.form", props: { api: "nope" } } },
    ];
    const refusals: [string, Value][] = [
      ["Bad", overlay("org", 0, none(), empty)],
      ["person-x", overlay("org", 0, none(), empty)],
      ["mine", overlay("person", 0, none(), empty)],
      ["views", overlay("org", 0, none(), badView)],
    ];
    for (const [slug, body] of refusals) {
      const refused = await app.refusal(admin, "PUT", `${OVERLAYS}/${slug}`, body);
      expect(refused, slug).toEqual(pair(400, "invalid_spec"));
    }
    const unknown = { name: "x", scope: "org", ops: [{ op: "explode" }] };
    const refused = await app.refusal(admin, "PUT", `${OVERLAYS}/x`, unknown);
    expect(refused).toEqual(pair(400, "invalid_body"));
    const writer = user(["platform:write"]);
    const denied = await app.status(writer, "PUT", `${OVERLAYS}/x`, overlay("org", 0, none(), empty));
    expect(denied).toBe(403);
    expect(await app.get(admin, OVERLAYS)).toEqual({ items: [], next_cursor: null });
    expect(await app.actions("platform/layout/overlays/%")).toEqual([]);
    await finish(app, temp);
  });

  test("a_persons_own_overlay_is_theirs_to_edit", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await overlaysForReach(app, admin);
    const builder = user(["builder"]);
    expect(await app.get(builder, ME)).toEqual({ ops: [], revision: 0 });
    expect((await app.ok(builder, "PUT", ME, myOps())).revision).toEqual(1);
    const saved = await app.ok(builder, "PUT", ME, myOps());
    expect(saved).toEqual({ ops: myOps().ops, revision: 2 });
    expect(await app.get(builder, ME)).toEqual(saved);
    expect((await app.get(user(["builder"]), ME)).revision).toEqual(0);
    const person = (await app.get(builder, LAYOUT)).overlays[2].slug;
    expect(typeof person).toBe("string");
    const uri = `${OVERLAYS}/${person}`;
    expect(await app.status(admin, "GET", uri, null)).toBe(404);
    expect(await app.status(admin, "DELETE", uri, null)).toBe(404);
    expect((await app.get(admin, OVERLAYS)).items.length).toBe(3);
    const bad = {
      ops: [{ op: "add", parent: "page:tasks", node: { id: "f", component: "os.record", props: {} } }],
    };
    expect(await app.refusal(builder, "PUT", ME, bad)).toEqual(pair(400, "invalid_spec"));
    for (const at of [LAYOUT, ME]) {
      expect(await app.status(Actor.anonymous(), "GET", at, null)).toBe(401);
    }
    expect(await app.status(Actor.anonymous(), "PUT", ME, myOps())).toBe(401);
    expect(await app.actions("platform/layout/person/%")).toEqual(["platform.layout.mine", "platform.layout.mine"]);
    await finish(app, temp);
  });

  test("a_layer_whose_page_names_an_archived_api_still_saves_its_other_edits", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    const rename = { op: "set", target: "space:ops", values: { title: "Operations" } };
    await putOverlay(app, admin, "box", box("Box", [page("parts-table", "Parts")]));
    const builder = user(["builder"]);
    await app.ok(builder, "PUT", ME, { ops: [page("my-parts", "Mine")] });
    /** The status, code and path of a refused save. */
    const refused = async (who: Actor, uri: string, body: Value): Promise<[number, string, string]> => {
      const [status, error] = await app.send(who, "PUT", uri, body);
      return [status, error.error.code, String(error.error.message).split(": ")[0] as string];
    };
    const api = "node.sections[0].props.api";
    for (const mode of ["archive", "purge"]) {
      expect(await app.status(admin, "DELETE", `/api/v1/platform/apis/parts?mode=${mode}`, null)).toBe(204);
      // The stored op stays as it was, wherever it now sits: the layer saves with a rename and a new name.
      const kept = await putOverlay(app, admin, "box", box(`Box ${mode}`, [rename, page("parts-table", "Parts")]));
      expect([kept.name, kept.ops.length]).toEqual([`Box ${mode}`, 2]);
      const mine = await app.ok(builder, "PUT", ME, { ops: [rename, page("my-parts", "Mine")] });
      expect(mine.ops.length).toBe(2);
      // A changed or newly added op naming the API is refused, at its own index, as before.
      const changed = box("Box", [rename, page("parts-table", "Parts renamed")]);
      expect(await refused(admin, `${OVERLAYS}/box`, changed)).toEqual([400, "invalid_spec", `ops[1].${api}`]);
      const added = box("Box", [rename, page("parts-table", "Parts"), page("parts-table", "Parts")]);
      expect(await refused(admin, `${OVERLAYS}/box`, added)).toEqual([400, "invalid_spec", `ops[2].${api}`]);
      const more = { ops: [rename, page("my-parts", "Mine"), page("more", "More")] };
      expect(await refused(builder, ME, more)).toEqual([400, "invalid_spec", `ops[2].${api}`]);
      expect(await refused(admin, `${OVERLAYS}/fresh`, box("Fresh", [page("parts-table", "Parts")]))).toEqual([
        400,
        "invalid_spec",
        `ops[0].${api}`,
      ]);
      // The resolved layout still answers, with the dangling page.
      expect(Object.keys((await app.get(admin, `${LAYOUT}/resolved`)).pages)).toContain("parts-table");
      if (mode === "archive") await app.ok(admin, "PUT", "/api/v1/platform/apis/parts", { spec: partsSpec() });
    }
    await finish(app, temp);
  });

  test("a_base_whose_page_names_an_archived_api_still_saves_its_other_edits", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    /** The status, code and message of a refused base. */
    const refused = async (layout: Value): Promise<[number, string, string]> => {
      const [status, error] = await app.send(admin, "PUT", BASE, layout);
      return [status, error.error.code, error.error.message];
    };
    const live = "must name a live config API";
    for (const mode of ["archive", "purge"]) {
      expect(await app.status(admin, "DELETE", `/api/v1/platform/apis/parts?mode=${mode}`, null)).toBe(204);
      // The view is bound as in the stored base: the base saves with a renamed space and a view put before it.
      const renamed = base();
      renamed.spaces[0].title = `Ops ${mode}`;
      renamed.pages.tasks.sections.unshift({ id: "intro", component: "os.text" });
      const saved = await app.ok(admin, "PUT", BASE, renamed);
      expect([saved.spaces[0].title, saved.pages.tasks.sections[1].props.api]).toEqual([`Ops ${mode}`, "parts"]);
      // A changed, moved or new binding to the API is refused at its own path, as before.
      const changed = base();
      changed.pages.tasks.sections[0].props.fields = ["name"];
      expect(await refused(changed)).toEqual([400, "invalid_spec", `pages.tasks.sections[0].props.api: ${live}`]);
      const moved = base();
      moved.pages.board.sections = moved.pages.tasks.sections;
      moved.pages.tasks.sections = [];
      expect(await refused(moved)).toEqual([400, "invalid_spec", `pages.board.sections[0].props.api: ${live}`]);
      const added = base();
      added.pages.more = { id: "more", sections: [{ id: "list", component: "os.form", props: { api: "parts" } }] };
      expect(await refused(added)).toEqual([400, "invalid_spec", `pages.more.sections[0].props.api: ${live}`]);
      if (mode === "archive") await app.ok(admin, "PUT", "/api/v1/platform/apis/parts", { spec: partsSpec() });
    }
    expect((await app.get(admin, BASE)).base).toEqual("stored-3");
    await finish(app, temp);
  });

  test("each_caller_gets_the_overlays_that_reach_them", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await overlaysForReach(app, admin);
    const builder = user(["builder"]);
    await app.ok(builder, "PUT", ME, myOps());
    const inputs = await app.get(builder, LAYOUT);
    const slugs = (inputs.overlays as Value[]).map((o) => o.slug as string);
    expect(slugs.slice(0, 2)).toEqual(["policy", "builders"]);
    expect(slugs[2]?.startsWith("person-"), JSON.stringify(inputs)).toBe(true);
    expect([inputs.overlays[0].locked, inputs.overlays[2].scope]).toEqual([true, "person"]);
    expect([inputs.base_version, inputs.plugins]).toEqual(["stored-1", []]);
    const resolved = await app.get(builder, `${LAYOUT}/resolved`);
    expect(resolved.revision).toEqual(inputs.revision);
    const ops = resolved.spaces[0];
    expect(ids(ops.nav)).toEqual(["parts", "tasks", "board"]);
    expect(ops.nav[2].hidden).toBe(true);
    expect([resolved.spaces[1].hidden, resolved.spaces[1].locked]).toEqual([true, true]);
    const warnings = resolved.warnings as Value[];
    expect([warnings.length, warnings[0]?.code, warnings[0]?.op]).toEqual([1, "locked", 0]);
    const member = user(["member"]);
    const theirs = await app.get(member, `${LAYOUT}/resolved`);
    expect(ids(theirs.spaces[0].nav)).toEqual(["tasks", "board"]);
    expect((await app.get(member, LAYOUT)).overlays.length).toBe(1);
    await app.ok(admin, "PUT", BASE, base());
    expect((await app.get(builder, LAYOUT)).revision).not.toEqual(inputs.revision);
    await finish(app, temp);
  });

  test("group_and_email_audiences_reach_sessions_and_api_keys", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    const engineering = { groups: ["Engineering"] };
    await putOverlay(app, admin, "eng", overlay("audience", 0, engineering, add("eng")));
    const byEmail = { people: ["ADA@example.com"] };
    await putOverlay(app, admin, "ada", overlay("audience", 1, byEmail, add("mine")));
    const resolved = `${LAYOUT}/resolved`;
    for (const actor of [ada(), adaKey()]) {
      expect(nav(await app.get(actor, resolved)), JSON.stringify(actor.data)).toEqual([
        "mine",
        "eng",
        "tasks",
        "board",
      ]);
    }
    const outsider = Actor.apiKey({ key_id: newId(), owner: newId(), scopes: ["member"] });
    for (const actor of [user(["member"]), outsider]) {
      expect(nav(await app.get(actor, resolved)), JSON.stringify(actor.data)).toEqual(["tasks", "board"]);
    }
    await finish(app, temp);
  });

  test("layout_reads_reserve_no_connection_across_audience_lookups", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    await putOverlay(app, admin, "eng", overlay("audience", 0, { groups: ["Engineering"] }, add("eng")));
    // Count the connections the handlers reserve from the pool.
    const db = app.state.db();
    const pool = db.pool();
    let reserved = 0;
    const counting = new Proxy(pool, {
      get(target, property) {
        if (property === "reserve") reserved += 1;
        return Reflect.get(target, property) as unknown;
      },
    });
    db.pool = () => counting;
    // Ada's group is looked up between the reads; the reads run on the pool, so nothing stays pinned meanwhile.
    expect((await app.get(ada(), LAYOUT)).overlays[0].slug).toBe("eng");
    expect(nav(await app.get(ada(), `${LAYOUT}/resolved`))).toEqual(["eng", "tasks", "board"]);
    expect(reserved).toBe(0);
    await finish(app, temp);
  });

  // The Rust suite does not cover this extractor order.
  // Axum ran the actor, path and JSON-body extractors before the handler's own checks.
  // A body that does not read answers 400 `invalid_body`, even for a caller the handler would refuse.
  // A bad slug counts only after the body reads.
  test("bodies_are_read_before_the_callers_rights_and_the_slug_are_checked", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    await withBase(app, admin);
    const writer = user(["platform:write"]);
    const anonymous = Actor.anonymous();
    const send = async (who: Actor, method: string, uri: string, text: string, type = "application/json") => {
      const [status, , bytes] = await app.raw(who, method, uri, [type, new TextEncoder().encode(text)]);
      const error = JSON.parse(new TextDecoder().decode(bytes)).error;
      // The rejection's wording follows the JSON reader: only its presence is checked, with the status and code.
      expect(error.message).toEqual(expect.stringMatching(/./));
      return [status, error.code];
    };
    expect(await send(writer, "PUT", BASE, '{"global":null}')).toEqual([400, "invalid_body"]);
    expect(await send(anonymous, "PUT", BASE, "{")).toEqual([400, "invalid_body"]);
    expect(await send(writer, "PUT", BASE, "{}", "text/plain")).toEqual([400, "invalid_body"]);
    expect(await send(writer, "PUT", `${OVERLAYS}/Bad`, '{"name":"x","scope":"org"}')).toEqual([400, "invalid_body"]);
    expect(await send(admin, "PUT", `${OVERLAYS}/Bad`, '{"name":"x","scope":"mine","ops":[]}')).toEqual([400, "invalid_body"]);
    expect(await send(anonymous, "PUT", ME, '{"ops":[{"op":"hide"}]}')).toEqual([400, "invalid_body"]);
    // Once the body reads, the handler's checks answer in their own order: rights, then the slug.
    expect(await app.refusal(writer, "PUT", `${OVERLAYS}/Bad`, overlay("org", 0, none(), []))).toEqual(pair(403, "forbidden"));
    expect(await app.refusal(anonymous, "PUT", ME, { ops: [] })).toEqual(pair(401, "unauthorized"));
    expect(await app.refusal(writer, "PUT", BASE, base())).toEqual(pair(403, "forbidden"));
    expect(await app.actions("platform/layout/%")).toEqual(["platform.layout.base"]);
    await finish(app, temp);
  });

  // The Rust suite does not cover these stored-number cases.
  // Layouts and overlays return from `jsonb` as serde_json read them: `Json<Layout>` and `Json<Vec<LayoutOp>>`.
  // A float such as `1.0` stays `1.0`, and integers past 2^53 stay exact.
  // Responses write them as serde_json did.
  test("stored_numbers_come_back_as_serde_wrote_them", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    const text = async (who: Actor, method: string, uri: string, body: string | null = null): Promise<[number, string]> => {
      const [status, , bytes] = await app.raw(who, method, uri, body === null ? null : ["application/json", new TextEncoder().encode(body)]);
      return [status, new TextDecoder().decode(bytes)];
    };
    // jsonb keeps numbers as `numeric`, which has no negative zero: `-0.0` comes back `0.0`, in Rust too.
    const props = '"props":{"big":12345678901234567890,"neg":0.0,"w":1.0}';
    const [put, saved] = await text(
      admin,
      "PUT",
      BASE,
      '{"spaces":[{"id":"ops","props":{"w":1.0,"big":12345678901234567890,"neg":-0.0},"nav":[{"id":"tasks"}]}]}',
    );
    expect(put).toBe(200);
    expect(saved).toContain(props);
    expect((await text(admin, "GET", BASE))[1]).toContain(props);
    const ops = '[{"op":"set","target":"space:ops","values":{"props":{"x":2.50,"w":3}}},' +
      '{"op":"move","target":"space:ops/nav:tasks","index":9223372036854775807}]';
    const [overlayStatus, overlayText] = await text(admin, "PUT", `${OVERLAYS}/floats`, `{"name":"Floats","scope":"org","ops":${ops}}`);
    expect(overlayStatus).toBe(200);
    expect(overlayText).toContain('"values":{"props":{"w":3,"x":2.5}}');
    expect(overlayText).toContain('"index":9223372036854775807');
    expect((await text(admin, "GET", `${OVERLAYS}/floats`))[1]).toContain('"values":{"props":{"w":3,"x":2.5}}');
    const [mineStatus] = await text(
      admin,
      "PUT",
      ME,
      '{"ops":[{"op":"add","parent":"space","node":{"id":"z","props":{"f":1e+300,"g":[0.1,7]}}}]}',
    );
    expect(mineStatus).toBe(200);
    expect((await text(admin, "GET", ME))[1]).toContain('"props":{"f":1e+300,"g":[0.1,7]}');
    const resolved = (await text(admin, "GET", `${LAYOUT}/resolved`))[1];
    expect(resolved).toContain('"props":{"big":12345678901234567890,"neg":0.0,"w":3,"x":2.5}');
    expect(resolved).toContain('"props":{"f":1e+300,"g":[0.1,7]}');
    // A stored op whose index is a float fails as serde fails on an `i64`: a database (decode) error.
    await app.state
      .db()
      .pool()
      .unsafe(`UPDATE omz.platform_layout_overlays SET ops = '[{"op":"move","target":"space:ops","index":1.0}]' WHERE slug = 'floats'`);
    const [undecoded, error] = await text(admin, "GET", `${OVERLAYS}/floats`);
    expect([undecoded, JSON.parse(error).error.code]).toEqual([500, "database_error"]);
    await finish(app, temp);
  });

  // This exactness case is not in the Rust suite.
  // Every revision is an `i64` column, read exactly by sqlx.
  // Past 2^53, base, overlay and own-overlay revisions stay exact in responses, layout inputs and audit entries.
  test("revisions_past_2_53_stay_exact", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const app = await newApp(temp.url);
    const admin = user(["admin"]);
    const pool = app.state.db().pool();
    const text = async (method: string, uri: string, body: string | null = null): Promise<[number, string]> => {
      const sent = body === null ? null : (["application/json", new TextEncoder().encode(body)] as [string, Uint8Array]);
      const [status, , bytes] = await app.raw(admin, method, uri, sent);
      return [status, new TextDecoder().decode(bytes)];
    };
    const layout = '{"spaces":[{"id":"ops"}]}';
    expect((await text("PUT", BASE, layout))[0]).toBe(200);
    await pool.unsafe("UPDATE omz.platform_layout_base SET revision = 9007199254740992");
    const [saved, savedText] = await text("PUT", BASE, layout);
    expect(saved).toBe(200);
    expect(savedText).toContain('"revision":"9007199254740993","base":"stored-9007199254740993"');
    expect((await text("GET", BASE))[1]).toContain('"base":"stored-9007199254740993"');

    const put = '{"name":"Big","scope":"org","ops":[]}';
    expect((await text("PUT", `${OVERLAYS}/big`, put))[0]).toBe(200);
    await pool.unsafe("UPDATE omz.platform_layout_overlays SET revision = 9007199254740992 WHERE slug = 'big'");
    const [again, againText] = await text("PUT", `${OVERLAYS}/big`, put);
    expect(again).toBe(200);
    expect(againText).toContain('"revision":9007199254740993,');
    expect((await text("GET", `${OVERLAYS}/big`))[1]).toContain('"revision":9007199254740993,');
    expect((await text("GET", OVERLAYS))[1]).toContain('"revision":9007199254740993,');
    const inputs = (await text("GET", LAYOUT))[1];
    expect(inputs).toContain('"base_version":"stored-9007199254740993"');
    expect(inputs).toContain('{"slug":"big","scope":"org","revision":9007199254740993,');

    expect((await text("PUT", ME, '{"ops":[]}'))[0]).toBe(200);
    await pool.unsafe("UPDATE omz.platform_layout_overlays SET revision = 9223372036854775806 WHERE scope = 'person'");
    const [mine, mineText] = await text("PUT", ME, '{"ops":[],"revision":-9223372036854775808}');
    expect(mine).toBe(200);
    expect(mineText).toBe('{"ops":[],"revision":9223372036854775807}');
    expect((await text("GET", ME))[1]).toBe('{"ops":[],"revision":9223372036854775807}');

    const audited = await pool.unsafe(
      "SELECT action, data::text AS data FROM omz.audit_log WHERE action LIKE 'platform.layout.%' ORDER BY at, id",
    );
    expect(audited.map((r) => `${r["action"]} ${r["data"]}`)).toEqual([
      'platform.layout.base {"revision": 1}',
      'platform.layout.base {"revision": 9007199254740993}',
      'platform.layout.overlay_put {"revision": 1}',
      'platform.layout.overlay_put {"revision": 9007199254740993}',
      'platform.layout.mine {"revision": 1}',
      'platform.layout.mine {"revision": 9223372036854775807}',
    ]);
    await finish(app, temp);
  });
});
