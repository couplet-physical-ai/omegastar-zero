// The base layout, org, audience and person overlays, and the resolved layout per caller.
//
// Handlers throw `OmzError` via platform/error.ts, matching Rust's `Err` returns.
// Rust's handler extracts the path first and the body second, before checking permission, sign-in or slug.
// Malformed bodies return `400 invalid_body` before `403` or `401`.
//
// Responses use the layout model's `jsonText`, which preserves serde's key order and sorts map keys, including keys
// that look like array indexes. It writes numbers through core's `jsonText`. Stored layouts, overlays and specs come
// from `jsonb` through core's `parseJson`. A float such as `1.0` arrives as an `F64` and is returned as `1.0`.
// Integers beyond 2^53 stay exact.

import { createHash } from "node:crypto";

import type { Context } from "hono";

import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  type Executor,
  jsonParam,
  OmzError,
  type OmzEnv,
  pathParam,
} from "../../../core/index.ts";
import { type ApiSpec, byteOrder, parseApiSpec } from "../apis/spec.ts";
import { audienceReaches, viewerOf } from "../audience.ts";
import { body } from "../body.ts";
import { invalidSpec, notFound, signedIn } from "../error.ts";
import { pagedAll } from "../paged.ts";
import { inputsFor } from "../plugins/index.ts";
import { fromJson } from "../plugins/model.ts";
import {
  jsonText,
  LAYOUT_SCHEMA,
  type Layout,
  type LayoutInputs,
  type LayoutNode,
  type LayoutOp,
  LayoutOpSchema,
  LayoutSchema,
  layoutEmpty,
  type MyOverlay,
  MyOverlaySchema,
  type Overlay,
  type OverlayInput,
  OverlayPutSchema,
  overlayFromRow,
  serializeLayout,
  serializeLayoutInputs,
  serializeLayoutOp,
  serializeMyOverlay,
  serializeOverlay,
} from "./model.ts";
import { type Layer, isNodeId, pluginLayer, resolve } from "./resolve.ts";
import { serializeAudience } from "../audience.ts";

/** A query's rows; core's pool reads `int8` exactly (a `bigint` beyond 2^53, as sqlx's `i64`). */
function queryRows(conn: Executor, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  return conn.unsafe(text, params as never[]) as unknown as Promise<Record<string, unknown>[]>;
}

const OVERLAY =
  "SELECT slug, name, scope, audience, priority, enabled, locked, ops, revision, updated_at " +
  "FROM omz.platform_layout_overlays";
/** The no-code views a section can be that read a config API through `props.api`. */
const API_VIEWS = ["os.table", "os.form", "os.record"] as const;

/** `Json(value)`: the layout model's [`jsonText`] (serde's text), `content-type: application/json`. */
function answer(c: Context<OmzEnv>, value: unknown): Response {
  return c.body(jsonText(value), 200, { "content-type": "application/json" });
}

/**
 * A stored JSON column decoded as sqlx's `Json<T>` does (serde over the stored JSON): a mismatch is sqlx's decode
 * error, a database error.
 */
function decode<T>(column: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw OmzError.db(new Error(`error occurred while decoding column "${column}": ${reason}`));
  }
}

/** An `Overlay` row (`sqlx::FromRow`); a column that does not decode is a database error. */
function overlayRow(row: Record<string, unknown>): Overlay {
  try {
    return overlayFromRow(row);
  } catch (error) {
    throw OmzError.db(error);
  }
}

async function storedBase(conn: Executor): Promise<Layout> {
  // `revision` is an `i64` (exact beyond 2^53).
  const rows = await queryRows(conn, "SELECT layout, revision FROM omz.platform_layout_base");
  const row = rows[0];
  if (row === undefined) return layoutEmpty("empty");
  const layout = decode("layout", () => fromJson(LayoutSchema, row["layout"]));
  const revision = row["revision"] as number | bigint;
  return { ...layout, revision: String(revision), base: `stored-${revision}` };
}

/** The overlays that apply to `actor`, in resolution order: org, matching audiences, then their own. */
async function overlaysFor(state: AppState, conn: Executor, actor: Actor): Promise<Overlay[]> {
  const shared = (
    await queryRows(conn, `${OVERLAY} WHERE enabled AND scope <> 'person' ORDER BY scope = 'audience', priority, slug`)
  ).map(overlayRow);
  const audiences = shared.filter((o) => o.scope !== "org").map((o) => o.audience);
  const viewer = await viewerOf(state, actor, audiences);
  const out = shared.filter((o) => o.scope === "org" || audienceReaches(o.audience, viewer));
  const person = actor.person();
  if (person !== undefined) {
    const own = await queryRows(conn, `${OVERLAY} WHERE person_id = $1`, [person]);
    const row = own[0];
    if (row !== undefined) out.push(overlayRow(row));
  }
  return out;
}

/**
 * The caller's base, overlays and plugins. Each read runs on the pool (0.3.0): the audience lookups between them
 * may wait on identity, and a connection reserved across them stayed pinned meanwhile.
 */
async function inputs(state: AppState, actor: Actor): Promise<[Layout, LayoutInputs]> {
  const conn = state.db().pool();
  const base = await storedBase(conn);
  const overlays = await overlaysFor(state, conn, actor);
  const plugins = await inputsFor(state, conn, actor);
  const hash = createHash("sha256");
  hash.update(Buffer.from(base.base, "utf8"));
  for (const o of overlays) hash.update(Buffer.from(`|${o.slug}:${o.revision}`, "utf8"));
  for (const p of plugins) hash.update(Buffer.from(`|${p.id}:${p.digest}`, "utf8"));
  const revision = hash.digest("hex").slice(0, 16);
  const overlayInputs: OverlayInput[] = overlays.map((o) => ({
    slug: o.slug,
    scope: o.scope,
    revision: o.revision,
    locked: o.locked,
    ops: o.ops,
  }));
  return [base, { revision, base_version: base.base, overlays: overlayInputs, plugins }];
}

/** `GET /api/v1/platform/layout` (`platform.layout.inputs`): the caller's layout inputs. */
export async function getInputs(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  signedIn(actor);
  const [, found] = await inputs(state, actor);
  return answer(c, serializeLayoutInputs(found));
}

/** `GET /api/v1/platform/layout/resolved` (`platform.layout.resolved`): every overlay and plugin applied. */
export async function getResolved(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  signedIn(actor);
  const [base, found] = await inputs(state, actor);
  const layers: Layer[] = found.overlays.map(
    (o): Layer => ({ overlay: o.slug, ops: o.ops, person: o.scope === "person", locked: o.locked }),
  );
  for (const plugin of found.plugins) {
    const layer = pluginLayer(plugin);
    if (layer !== null) layers.push(layer);
  }
  const resolved = resolve(base, layers);
  return answer(c, serializeLayout({ ...resolved, revision: found.revision }));
}

/** `GET /api/v1/platform/layout/base` (`platform.layout.base`): the stored base layout. */
export async function getBase(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  signedIn(actorOf(c));
  return answer(c, serializeLayout(await storedBase(state.db().pool())));
}

async function liveSpecs(conn: Executor): Promise<Map<string, ApiSpec>> {
  const rows = await conn.unsafe("SELECT slug, spec FROM omz.platform_apis WHERE status = 'live'");
  const out = new Map<string, ApiSpec>();
  for (const row of rows) {
    out.set(String(row.slug), decode("spec", () => parseApiSpec(row.spec)));
  }
  return out;
}

/**
 * The bindings of a stored base, counted: where each no-code view sits (list names and node ids from the root),
 * with its view, API and fields.
 */
type Bindings = Map<string, number>;

/** A no-code view's binding as text, keyed by where it sits; `null` for a node that reads no config API. */
function bindingOf(node: LayoutNode, where: readonly string[]): string | null {
  const component = node.component;
  if (component == null || !(API_VIEWS as readonly string[]).includes(component)) return null;
  const api = Object.hasOwn(node.props, "api") ? node.props.api : null;
  const fields = Object.hasOwn(node.props, "fields") ? node.props.fields : null;
  return jsonText([where, component, api ?? null, fields ?? null]);
}

/** The lists of a node's children, by name. */
function kidsOf(node: LayoutNode): [string, LayoutNode[]][] {
  return [
    ["nav", node.nav],
    ["sections", node.sections],
    ["children", node.children],
  ];
}

/** Every no-code view of `layout`, counted by binding. */
function bindings(layout: Layout): Bindings {
  const found: Bindings = new Map();
  const walk = (node: LayoutNode, where: string[]): void => {
    const key = bindingOf(node, where);
    if (key !== null) found.set(key, (found.get(key) ?? 0) + 1);
    for (const [name, list] of kidsOf(node)) for (const kid of list) walk(kid, [...where, name, kid.id]);
  };
  for (const node of layout.global) walk(node, ["global", node.id]);
  for (const node of layout.spaces) walk(node, ["spaces", node.id]);
  for (const [id, page] of Object.entries(layout.pages)) walk(page, ["pages", id]);
  return found;
}

/**
 * The bindings of the stored base, locked for the save; none when no base is stored or it does not read.
 * A view bound as it is there was checked when it was saved, so a save does not check it again (0.3.0).
 * So a page whose API was archived later stays in the base, and the rest of the base can still be edited.
 */
async function storedBindings(tx: Executor): Promise<Bindings> {
  const [row] = await queryRows(tx, "SELECT layout FROM omz.platform_layout_base FOR UPDATE");
  if (row === undefined) return new Map();
  try {
    return bindings(fromJson(LayoutSchema, row["layout"]));
  } catch {
    return new Map();
  }
}

/** Whether `node` is bound as a view at the same place in the stored base, which then counts as used. */
function unchanged(node: LayoutNode, where: readonly string[], stored: Bindings | undefined): boolean {
  if (stored === undefined) return false;
  const key = bindingOf(node, where);
  const left = key === null ? 0 : (stored.get(key) ?? 0);
  if (key === null || left === 0) return false;
  stored.set(key, left - 1);
  return true;
}

/**
 * Every node id is valid and every no-code view names a live API and fields it has.
 * With `stored` (a base save), a view bound as at the same place in the stored base is not checked again.
 */
function checkNode(
  node: LayoutNode,
  path: string,
  apis: Map<string, ApiSpec>,
  stored?: Bindings,
  where: readonly string[] = [],
): void {
  if (!isNodeId(node.id)) {
    throw invalidSpec(`${path}.id`, "must match ^[a-z0-9][a-z0-9._:/~-]{0,127}$");
  }
  const component = node.component;
  if (component != null && (API_VIEWS as readonly string[]).includes(component) && !unchanged(node, where, stored)) {
    const api = Object.hasOwn(node.props, "api") ? node.props.api : undefined;
    const slug = typeof api === "string" ? api : "";
    const spec = apis.get(slug);
    if (spec === undefined) throw invalidSpec(`${path}.props.api`, "must name a live config API");
    const listed = Object.hasOwn(node.props, "fields") ? node.props.fields : undefined;
    const fields: unknown[] = Array.isArray(listed) ? listed : [];
    if (fields.some((f) => typeof f !== "string" || !Object.hasOwn(spec.fields, f))) {
      throw invalidSpec(`${path}.props.fields`, "must list fields of the API");
    }
  }
  for (const [key, list] of kidsOf(node)) {
    list.forEach((kid, i) => checkNode(kid, `${path}.${key}[${i}]`, apis, stored, [...where, key, kid.id]));
  }
}

const SHARED_OPS = "SELECT ops FROM omz.platform_layout_overlays WHERE slug = $1 AND scope <> 'person' FOR UPDATE";
const PERSON_OPS = "SELECT ops FROM omz.platform_layout_overlays WHERE person_id = $1 FOR UPDATE";

/** The ops an overlay stores, locked for the save; none when it has no row or its ops do not read. */
async function storedOps(tx: Executor, text: string, key: string): Promise<LayoutOp[]> {
  const [row] = await queryRows(tx, text, [key]);
  if (row === undefined) return [];
  try {
    return fromJson(z.array(LayoutOpSchema), row["ops"]);
  } catch {
    return [];
  }
}

/**
 * Checks the `add` ops a save adds or changes against the live config APIs, named by their index in `ops`.
 * An op the stored overlay already holds is not checked again (0.3.0).
 * So a page whose API was archived later stays in the layer, and the rest of the layer can still be edited.
 */
async function checkOps(tx: Executor, ops: readonly LayoutOp[], stored: readonly LayoutOp[]): Promise<void> {
  const kept = new Map<string, number>();
  for (const op of stored) {
    if (op.op !== "add") continue;
    const key = jsonText(serializeLayoutOp(op));
    kept.set(key, (kept.get(key) ?? 0) + 1);
  }
  const fresh: [LayoutNode, string][] = [];
  ops.forEach((op, i) => {
    if (op.op !== "add") return;
    const key = jsonText(serializeLayoutOp(op));
    const left = kept.get(key) ?? 0;
    if (left > 0) kept.set(key, left - 1);
    else fresh.push([op.node, `ops[${i}].node`]);
  });
  if (fresh.length === 0) return;
  const apis = await liveSpecs(tx);
  for (const [node, path] of fresh) checkNode(node, path, apis);
}

/** `PUT /api/v1/platform/layout/base` (`platform.layout.base_set`): replace the base layout (admin). */
export async function putBase(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const layout = await body(c, LayoutSchema);
  actor.require("platform:admin");
  const saved = await state.db().transaction(async (tx) => {
    const apis = await liveSpecs(tx);
    const before = await storedBindings(tx);
    const lists: [string, LayoutNode[]][] = [
      ["global", layout.global],
      ["spaces", layout.spaces],
    ];
    for (const [key, list] of lists) {
      list.forEach((node, i) => checkNode(node, `${key}[${i}]`, apis, before, [key, node.id]));
    }
    for (const id of Object.keys(layout.pages).toSorted(byteOrder)) {
      checkNode(layout.pages[id] as LayoutNode, `pages.${id}`, apis, before, ["pages", id]);
    }
    const stored: Layout = { ...layout, schema: LAYOUT_SCHEMA, warnings: [] };
    const [row] = await queryRows(
      tx,
      "INSERT INTO omz.platform_layout_base AS b (layout, revision, updated_by) VALUES ($1, 1, $2) " +
        "ON CONFLICT (singleton) DO UPDATE SET layout = EXCLUDED.layout, revision = b.revision + 1, " +
        "updated_at = now(), updated_by = EXCLUDED.updated_by RETURNING revision",
      [jsonParam(tx, serializeLayout(stored)), actor.person() ?? null],
    );
    const revision = row?.["revision"] as number | bigint;
    await audit.record(tx, actor, "platform.layout.base", "platform/layout/base", { revision });
    return await storedBase(tx);
  });
  return answer(c, serializeLayout(saved));
}

/** `GET /api/v1/platform/layout/overlays` (`platform.layout.overlays`): the org and audience overlays. */
export async function listOverlays(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  actorOf(c).require("platform:read");
  const rows = await queryRows(
    state.db().pool(),
    `${OVERLAY} WHERE scope <> 'person' ORDER BY scope = 'audience', priority, slug`,
  );
  const overlays = rows.map((row) => serializeOverlay(overlayRow(row)));
  return answer(c, pagedAll(overlays));
}

async function sharedOverlay(conn: Executor, slug: string): Promise<Overlay> {
  const rows = await queryRows(conn, `${OVERLAY} WHERE slug = $1 AND scope <> 'person'`, [slug]);
  const row = rows[0];
  if (row === undefined) throw notFound("overlay");
  return overlayRow(row);
}

/** `GET /api/v1/platform/layout/overlays/{slug}` (`platform.layout.overlay`). */
export async function getOverlay(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  actor.require("platform:read");
  return answer(c, serializeOverlay(await sharedOverlay(state.db().pool(), slug)));
}

function isAsciiLowerOrDigit(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "0" && c <= "9");
}

/** `^[a-z0-9][a-z0-9-]{0,63}$` (at most 64 UTF-8 bytes) and not `person-…`. */
export function isOverlaySlug(slug: string): boolean {
  const chars = [...slug];
  const first = chars[0];
  return (
    first !== undefined &&
    isAsciiLowerOrDigit(first) &&
    Buffer.byteLength(slug, "utf8") <= 64 &&
    chars.slice(1).every((ch) => isAsciiLowerOrDigit(ch) || ch === "-") &&
    !slug.startsWith("person-")
  );
}

/** `PUT /api/v1/platform/layout/overlays/{slug}` (`platform.layout.overlay_put`): create or replace (admin). */
export async function putOverlay(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const put = await body(c, OverlayPutSchema);
  actor.require("platform:admin");
  if (!isOverlaySlug(slug)) {
    throw invalidSpec("slug", "must match ^[a-z0-9][a-z0-9-]{0,63}$ and not start with person-");
  }
  if (put.scope === "person") {
    throw invalidSpec("scope", "must be org or audience; people edit their own at /api/v1/platform/layout/me");
  }
  const saved = await state.db().transaction(async (tx) => {
    await checkOps(tx, put.ops, await storedOps(tx, SHARED_OPS, slug));
    await tx.unsafe(
      "INSERT INTO omz.platform_layout_overlays AS o (slug, scope, name, audience, priority, enabled, locked, ops, updated_by) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) " +
        "ON CONFLICT (slug) DO UPDATE SET scope = EXCLUDED.scope, name = EXCLUDED.name, audience = EXCLUDED.audience, " +
        "priority = EXCLUDED.priority, enabled = EXCLUDED.enabled, locked = EXCLUDED.locked, ops = EXCLUDED.ops, " +
        "revision = o.revision + 1, updated_at = now(), updated_by = EXCLUDED.updated_by WHERE o.scope <> 'person'",
      [
        slug,
        put.scope,
        put.name,
        jsonParam(tx, serializeAudience(put.audience)),
        put.priority,
        put.enabled,
        put.locked,
        jsonParam(tx, put.ops.map(serializeLayoutOp)),
        actor.person() ?? null,
      ],
    );
    const overlay = await sharedOverlay(tx, slug);
    await audit.record(tx, actor, "platform.layout.overlay_put", `platform/layout/overlays/${slug}`, {
      revision: overlay.revision,
    });
    return overlay;
  });
  return answer(c, serializeOverlay(saved));
}

/** `DELETE /api/v1/platform/layout/overlays/{slug}` (`platform.layout.overlay_delete`): 204 (admin). */
export async function deleteOverlay(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  actor.require("platform:admin");
  await state.db().transaction(async (tx) => {
    const gone = await tx.unsafe(
      "DELETE FROM omz.platform_layout_overlays WHERE slug = $1 AND scope <> 'person'",
      [slug],
    );
    if (gone.count === 0) throw notFound("overlay");
    await audit.record(tx, actor, "platform.layout.overlay_delete", `platform/layout/overlays/${slug}`, {});
  });
  return c.body(null, 204);
}

async function mine(conn: Executor, person: string): Promise<MyOverlay> {
  const rows = await queryRows(conn, "SELECT ops, revision FROM omz.platform_layout_overlays WHERE person_id = $1", [
    person,
  ]);
  const row = rows[0];
  if (row === undefined) return { ops: [], revision: 0 };
  const ops = decode("ops", () => fromJson(z.array(LayoutOpSchema), row["ops"]));
  return { ops, revision: row["revision"] as number | bigint };
}

/** `GET /api/v1/platform/layout/me` (`platform.layout.mine`): the caller's own overlay. */
export async function getMine(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const person = signedIn(actorOf(c));
  return answer(c, serializeMyOverlay(await mine(state.db().pool(), person)));
}

/** `PUT /api/v1/platform/layout/me` (`platform.layout.mine_set`): replace the caller's own overlay. */
export async function putMine(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const sent = await body(c, MyOverlaySchema);
  const person = signedIn(actor);
  const saved = await state.db().transaction(async (tx) => {
    await checkOps(tx, sent.ops, await storedOps(tx, PERSON_OPS, person));
    await tx.unsafe(
      "INSERT INTO omz.platform_layout_overlays AS o (slug, scope, person_id, name, ops, updated_by) " +
        "VALUES ($1, 'person', $2, '', $3, $2) " +
        "ON CONFLICT (person_id) DO UPDATE SET ops = EXCLUDED.ops, revision = o.revision + 1, updated_at = now()",
      [`person-${person}`, person, jsonParam(tx, sent.ops.map(serializeLayoutOp))],
    );
    const own = await mine(tx, person);
    await audit.record(tx, actor, "platform.layout.mine", `platform/layout/person/${person}`, {
      revision: own.revision,
    });
    return own;
  });
  return answer(c, serializeMyOverlay(saved));
}
