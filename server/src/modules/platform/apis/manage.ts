// Management routes for config APIs and their OpenAPI documents.
// They create, update, validate, archive or purge APIs, and manage revisions.
// They expose one API's OpenAPI and TypeScript and combine OpenAPI for every live config API.
//
// Handlers use `(c, state) => Promise<Response>` and throw core's `OmzError`.
// `postgres.js` returns `timestamptz` as chrono text.
// Specs in `jsonb` are read with `deserializeApiSpec` and written with `serializeApiSpec`.
// This matches sqlx's `Json<ApiSpec>` decoding and serde's round trips.
// Specs use `jsonParam` with `jsonText`, which preserves number fields such as `1.0`.
// Revisions' `spec` and `changes` use core's `serde_json::Value` representation: sorted keys and `F64` values.
// Responses use core's `json`.
//
// Core's serde layer reads request bodies and query strings.
// It uses `jsonBody` through `body`, `queryParams`, `listQuery`, and `ListQuery.cursorKey`.
// The schemas mirror the Rust types without zod checks or transforms.
// `ApiSpecBodySchema` reads a body's spec. `apiSpecFromBody` immediately converts it to an `ApiSpec`.

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  actorOf,
  audit,
  type Executor,
  i64Exact,
  json,
  jsonParam,
  listQuery,
  type OmzEnv,
  OmzError,
  type OpenApi,
  Page,
  parseJsonLossless,
  pathParam,
  queryParams,
  serde,
  sqlState,
  type Tx,
  value as anyValue,
} from "../../../core/index.ts";
import { body } from "../body.ts";
import { invalidSpec } from "../error.ts";
import { pagedFrom } from "../paged.ts";
import * as access from "./access.ts";
import { typescript } from "./describe.ts";
import { type Change, changeDdl, plan as migratePlan } from "./migrate.ts";
import { document } from "./openapi.ts";
import {
  type ApiSpec,
  ApiSpecBodySchema,
  apiSpecFromBody,
  deserializeApiSpec,
  intValue,
  type Issue,
  isSlug,
  serializeApiSpec,
  specIssues,
  table,
} from "./spec.ts";

// Wire types

export type ApiStatus = "live" | "archived";

/** A config API as stored: its current spec and revision. */
export interface ApiDetail {
  slug: string;
  status: ApiStatus;
  /** An `i64`: a `bigint` beyond 2^53. */
  revision: number | bigint;
  spec: ApiSpec;
  created_at: string;
  updated_at: string;
}

export interface NewApi {
  /** `^[a-z][a-z0-9-]{0,29}$`; the records live at `/api/v1/x/<slug>`. */
  slug: string;
  spec: ApiSpec;
  note: string;
}

export interface ApiUpdate {
  spec: ApiSpec;
  note: string;
  /** The revision this update was made from; a newer stored one is a `409 stale_revision`. An `i64`. */
  revision?: number | bigint | null | undefined;
  /** Stored fields the spec removes whose columns and data may be deleted. */
  drop: string[];
}

/** The saved API and the schema changes the save made. */
export interface Saved {
  api: ApiDetail;
  changes: Change[];
}

export interface ValidateBody {
  slug: string;
  spec: unknown;
  drop: string[];
}

/** What saving the spec would do: its problems, or the schema changes. */
export interface Validation {
  ok: boolean;
  issues: Issue[];
  changes: Change[];
}

export interface Revision {
  /** An `i64`: a `bigint` beyond 2^53. */
  revision: number | bigint;
  spec: unknown;
  changes: unknown;
  note: string;
  actor_id: string | null;
  created_at: string;
}

/** `archive` (default): hide the API and keep its table and records; `purge`: drop the table and every record (admin). */
export type DeleteMode = "archive" | "purge";
export const DeleteModeSchema = serde(z.enum(["archive", "purge"]), { name: "DeleteMode" });

/** `Query<DeleteQuery>`: `#[serde(default)] mode` (archive); unknown keys are ignored. */
const DeleteQuerySchema = serde(z.object({ mode: DeleteModeSchema.default("archive") }), { name: "DeleteQuery" });

/** `NewApi` as serde reads it; `spec` is spec.ts' raw mirror (turn it into an `ApiSpec` with `apiSpecFromBody`). */
export const NewApiSchema = serde(
  z.object({
    slug: z.string(),
    spec: ApiSpecBodySchema,
    note: z.string().default(""),
  }),
  { name: "NewApi" },
);

/** `ApiUpdate` as serde reads it (`revision` an exact `Option<i64>`, `note` and `drop` default). */
export const ApiUpdateSchema = serde(
  z.object({
    spec: ApiSpecBodySchema,
    note: z.string().default(""),
    revision: serde(i64Exact().nullish(), { default: true }),
    drop: z.array(z.string()).default(() => []),
  }),
  { name: "ApiUpdate" },
);

/** `ValidateBody` as serde reads it: `spec` is any JSON value, read as an `ApiSpec` by the handler. */
export const ValidateBodySchema = serde(
  z.object({
    slug: z.string(),
    spec: anyValue(),
    drop: z.array(z.string()).default(() => []),
  }),
  { name: "ValidateBody" },
);

/** `Option<String>` / `Option<i64>` keys of the list and revisions cursors. */
const SlugKey = z.string();
const RevisionKey = i64Exact();

/** `ApiDetail` as serde writes it. */
export function serializeApiDetail(api: ApiDetail): Record<string, unknown> {
  return {
    slug: api.slug,
    status: api.status,
    revision: api.revision,
    spec: serializeApiSpec(api.spec),
    created_at: api.created_at,
    updated_at: api.updated_at,
  };
}

/** `Change` as serde writes it: the `op` tag first, then the fields in declaration order. */
export function serializeChange(change: Change): Record<string, unknown> {
  switch (change.op) {
    case "create_table":
      return { op: change.op };
    case "add_column":
      return { op: change.op, field: change.field, column_type: change.column_type };
    case "rename_column":
      return { op: change.op, from: change.from, to: change.to };
    case "drop_column":
      return { op: change.op, field: change.field };
    case "create_unique":
      return { op: change.op, name: change.name, fields: [...change.fields] };
    case "drop_unique":
      return { op: change.op, name: change.name };
  }
}

/** `Saved` as serde writes it. */
export function serializeSaved(saved: Saved): Record<string, unknown> {
  return { api: serializeApiDetail(saved.api), changes: saved.changes.map(serializeChange) };
}

/** `Validation` as serde writes it. */
export function serializeValidation(validation: Validation): Record<string, unknown> {
  return {
    ok: validation.ok,
    issues: validation.issues.map((i) => ({ path: i.path, reason: i.reason })),
    changes: validation.changes.map(serializeChange),
  };
}

/** `Revision` as serde writes it. */
export function serializeRevision(revision: Revision): Record<string, unknown> {
  return {
    revision: revision.revision,
    spec: revision.spec,
    changes: revision.changes,
    note: revision.note,
    actor_id: revision.actor_id,
    created_at: revision.created_at,
  };
}

// Helpers

const SELECT = "SELECT slug, status, revision, spec, created_at, updated_at FROM omz.platform_apis";
const SLUG_RULE = "must match ^[a-z][a-z0-9-]{0,29}$";

/** A stored spec read as sqlx's `Json<ApiSpec>` does; a spec that does not read is a decode error (500). */
function storedSpec(value: unknown): ApiSpec {
  const parsed = deserializeApiSpec(value);
  if (!parsed.ok) throw OmzError.db(parsed.error);
  return parsed.value;
}

function detailOf(row: Record<string, unknown>): ApiDetail {
  return {
    slug: row["slug"] as string,
    status: row["status"] as ApiStatus,
    revision: row["revision"] as number | bigint,
    spec: storedSpec(row["spec"]),
    created_at: row["created_at"] as string,
    updated_at: row["updated_at"] as string,
  };
}

/** A query's rows, `bigint` columns exact (sqlx's `i64`). */
async function run(conn: Executor, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  try {
    return (await conn.unsafe(text, params as never[])) as unknown as Record<string, unknown>[];
  } catch (error) {
    throw OmzError.from(error);
  }
}

function mayRead(actor: Actor, slug: string): void {
  if (actor.can("platform:read")) return;
  actor.require(`x.${slug}:read`);
}

async function detail(conn: Executor, slug: string): Promise<ApiDetail> {
  const [row] = await run(conn, `${SELECT} WHERE slug = $1`, [slug]);
  if (row === undefined) throw OmzError.notFound("api");
  return detailOf(row);
}

function specError(issues: readonly Issue[]): OmzError {
  const text = issues.map((i) => `${i.path}: ${i.reason}`);
  return invalidSpec("spec", text.join("; "));
}

type Expect = { kind: "new" } | { kind: "existing"; base: number | bigint | undefined };

type Planned = { ok: true; value: Change[] } | { ok: false; error: Issue[] };

/** Checks `spec` against the stored one and plans the table changes. */
async function plan(
  conn: Tx,
  slug: string,
  spec: ApiSpec,
  drop: readonly string[],
): Promise<[ApiDetail | undefined, Planned]> {
  const [row] = await run(conn, `${SELECT} WHERE slug = $1 FOR UPDATE`, [slug]);
  const stored = row === undefined ? undefined : detailOf(row);
  const live = (await run(conn, "SELECT slug FROM omz.platform_apis WHERE status = 'live'")).map(
    (r) => r["slug"] as string,
  );
  const issues = specIssues(spec, (to) => to === slug || live.some((s) => s === to));
  if (issues.length > 0) return [stored, { ok: false, error: issues }];
  const changes = migratePlan(stored?.spec, spec, drop);
  return [stored, changes];
}

async function apply(conn: Tx, slug: string, changes: readonly Change[]): Promise<void> {
  for (const change of changes) {
    try {
      await conn.unsafe(changeDdl(change, slug));
    } catch (error) {
      if (change.op === "create_unique" && sqlState(error) === "23505") {
        throw invalidSpec(
          `rules.unique.${change.name}`,
          "stored records already share values of these fields; change them first",
        );
      }
      throw OmzError.from(error);
    }
    switch (change.op) {
      case "rename_column":
        await run(conn, "UPDATE omz.platform_sequences SET field = $3 WHERE slug = $1 AND field = $2", [
          slug,
          change.from,
          change.to,
        ]);
        break;
      case "drop_column":
        await run(conn, "DELETE FROM omz.platform_sequences WHERE slug = $1 AND field = $2", [slug, change.field]);
        break;
      case "create_table":
      case "add_column":
      case "create_unique":
      case "drop_unique":
        break;
    }
  }
}

/** A create whose slug an archived API holds: the same `409 api_exists`, saying how to restore or free it (0.3.0). */
function archivedExists(slug: string): OmzError {
  return OmzError.domain(
    409,
    "api_exists",
    `an API with the slug ${slug} exists and is archived`,
    `Restore it with PUT /api/v1/platform/apis/${slug}, ` +
      `or free the slug with DELETE /api/v1/platform/apis/${slug}?mode=purge, which deletes its records.`,
  );
}

/** Saves the API; also says whether it was live before, so a plain update can skip registering its roles. */
async function save(
  state: AppState,
  actor: Actor,
  slug: string,
  input: ApiUpdate,
  expect: Expect,
): Promise<[Saved, boolean]> {
  // Core's `transaction`: a refusal thrown inside (such as `apply`'s `invalid_spec` for the unique violation it
  // caught) rolls the transaction back and surfaces as itself, as `?` returned it in Rust.
  return state.db().transaction(async (tx): Promise<[Saved, boolean]> => {
    const [stored, changes] = await plan(tx, slug, input.spec, input.drop);
    if (expect.kind === "new" && stored?.status === "archived") throw archivedExists(slug);
    if (expect.kind === "new" && stored !== undefined) {
      throw OmzError.conflict("api_exists", `an API with the slug ${slug} exists`);
    }
    if (expect.kind === "existing" && stored === undefined) throw OmzError.notFound("api");
    if (expect.kind === "existing" && expect.base !== undefined && stored !== undefined) {
      if (BigInt(stored.revision) !== BigInt(expect.base)) {
        throw OmzError.conflict("stale_revision", `the API is at revision ${stored.revision}, not ${expect.base}`);
      }
    }
    if (!changes.ok) throw specError(changes.error);
    await apply(tx, slug, changes.value);
    const person = actor.person() ?? null;
    const specValue = serializeApiSpec(input.spec);
    const [row] = await run(
      tx,
      "INSERT INTO omz.platform_apis AS a (slug, status, spec, revision, updated_by) VALUES ($1, 'live', $2, 1, $3) " +
        "ON CONFLICT (slug) DO UPDATE SET status = 'live', spec = EXCLUDED.spec, revision = a.revision + 1, " +
        "updated_at = now(), updated_by = EXCLUDED.updated_by " +
        "RETURNING slug, status, revision, spec, created_at, updated_at",
      [slug, jsonParam(tx, specValue), person],
    );
    if (row === undefined) throw OmzError.notFound("api");
    const api = detailOf(row);
    const changesValue = changes.value.map(serializeChange);
    await run(
      tx,
      "INSERT INTO omz.platform_api_revisions (slug, revision, spec, changes, note, actor_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [slug, api.revision, jsonParam(tx, specValue), jsonParam(tx, changesValue), input.note, person],
    );
    const verb = stored === undefined ? "create" : "update";
    const data = { revision: api.revision, changes: changesValue, note: input.note };
    await audit.record(tx, actor, `platform.api.${verb}`, `platform/apis/${slug}`, data);
    return [{ api, changes: changes.value }, stored?.status === "live"];
  });
}

// Handlers

/** `GET /api/v1/platform/apis` (`platform.apis.list`): config APIs, archived ones included. */
export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const page = listQuery(c);
  actor.require("platform:read");
  const after = page.cursorKey(SlugKey);
  const rows = await run(
    state.db().pool(),
    `${SELECT} WHERE $1::text IS NULL OR slug > $1 ORDER BY slug LIMIT $2`,
    [after ?? null, page.fetch()],
  );
  const apis = rows.map(detailOf);
  const result = pagedFrom(Page.fromRows(apis, page, (api) => api.slug));
  return json(c, { items: result.items.map(serializeApiDetail), next_cursor: result.next_cursor });
}

/** `GET /api/v1/platform/apis/{slug}` (`platform.apis.get`): a config API's spec. */
export async function get(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  mayRead(actor, slug);
  return json(c, serializeApiDetail(await detail(state.db().pool(), slug)));
}

/** `POST /api/v1/platform/apis` (`platform.apis.create`): creates a config API and its table. */
export async function create(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const raw = await body(c, NewApiSchema);
  const input: NewApi = { slug: raw.slug, spec: apiSpecFromBody(raw.spec), note: raw.note };
  actor.require("platform:write");
  if (!isSlug(input.slug)) throw invalidSpec("slug", SLUG_RULE);
  const asUpdate: ApiUpdate = { spec: input.spec, note: input.note, revision: null, drop: [] };
  const [saved] = await save(state, actor, input.slug, asUpdate, { kind: "new" });
  await access.register(state, input.slug);
  return json(c, serializeSaved(saved), 201);
}

/** `PUT /api/v1/platform/apis/{slug}` (`platform.apis.update`): saves a new revision and migrates the table. */
export async function update(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const raw = await body(c, ApiUpdateSchema);
  const input: ApiUpdate = {
    spec: apiSpecFromBody(raw.spec),
    note: raw.note,
    revision: raw.revision ?? undefined,
    drop: raw.drop,
  };
  actor.require("platform:write");
  const base = input.revision ?? undefined;
  const [saved, wasLive] = await save(state, actor, slug, input, { kind: "existing", base });
  // A restore makes the API live again and registers its roles; a plain update keeps the roles it has.
  await access.saved(state, slug, wasLive);
  return json(c, serializeSaved(saved));
}

/** Thrown inside the validate transaction to roll it back with its result. */
class Rollback {
  constructor(readonly planned: Planned) {}
}

/** `POST /api/v1/platform/apis/_validate` (`platform.apis.validate`): checks a spec without saving it. */
export async function validate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const raw = await body(c, ValidateBodySchema);
  const input: ValidateBody = { slug: raw.slug, spec: raw.spec, drop: raw.drop };
  actor.require("platform:write");
  // `serde_json::from_value::<ApiSpec>(body.spec)`: the spec as a `Value` (keys sorted, `1.0` a float).
  const parsed = deserializeApiSpec(input.spec);
  if (!parsed.ok) {
    const issue: Issue = { path: "spec", reason: parsed.error.message };
    return json(c, serializeValidation({ ok: false, issues: [issue], changes: [] }));
  }
  const spec = parsed.value;
  let planned: Planned;
  try {
    // `begin`, `plan`, `rollback`: the transaction only holds what `plan` reads and locks.
    await state.db().transaction(async (tx) => {
      const [, result] = await plan(tx, input.slug, spec, input.drop);
      throw new Rollback(result);
    });
    throw new Error("unreachable: the validate transaction always rolls back");
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
    planned = error.planned;
  }
  const validation: Validation = planned.ok
    ? { ok: true, issues: [], changes: planned.value }
    : { ok: false, issues: planned.error, changes: [] };
  if (!isSlug(input.slug)) {
    validation.ok = false;
    validation.issues.unshift({ path: "slug", reason: SLUG_RULE });
  }
  return json(c, serializeValidation(validation));
}

/**
 * `DELETE /api/v1/platform/apis/{slug}` (`platform.apis.delete`) archives a config API while keeping its records.
 * Admins can pass `?mode=purge` to drop its table.
 */
export async function del(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const { mode } = queryParams(c, DeleteQuerySchema);
  actor.require(mode === "archive" ? "platform:write" : "platform:admin");
  await state.db().transaction(async (tx) => {
    const [found] = await run(tx, "SELECT slug FROM omz.platform_apis WHERE slug = $1 FOR UPDATE", [slug]);
    if (found === undefined) throw OmzError.notFound("api");
    let verb: string;
    if (mode === "archive") {
      await run(
        tx,
        "UPDATE omz.platform_apis SET status = 'archived', updated_at = now(), updated_by = $2 WHERE slug = $1",
        [slug, actor.person() ?? null],
      );
      verb = "archive";
    } else {
      await run(tx, `DROP TABLE IF EXISTS ${table(slug)}`);
      await run(tx, "DELETE FROM omz.platform_apis WHERE slug = $1", [slug]);
      verb = "purge";
    }
    await audit.record(tx, actor, `platform.api.${verb}`, `platform/apis/${slug}`, {});
  });
  // An archive keeps the roles and every grant of them for the restore; a purge takes them away.
  if (mode === "purge") await access.unregister(state, slug);
  return c.body(null, 204);
}

/** `GET /api/v1/platform/apis/{slug}/revisions` (`platform.apis.revisions`): saved revisions, newest first. */
export async function revisions(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const page = listQuery(c);
  actor.require("platform:read");
  const pool = state.db().pool();
  await detail(pool, slug);
  const before = page.cursorKey(RevisionKey);
  // `spec` and `changes` are `jsonb`, which core's pool reads as `serde_json::Value` (keys sorted, `1.0` a float).
  const rows = await run(
    pool,
    "SELECT revision, spec, changes, note, actor_id, created_at FROM omz.platform_api_revisions " +
      "WHERE slug = $1 AND ($2::bigint IS NULL OR revision < $2) ORDER BY revision DESC LIMIT $3",
    [slug, before ?? null, page.fetch()],
  );
  const items: Revision[] = rows.map((r) => ({
    revision: r["revision"] as number | bigint,
    spec: r["spec"],
    changes: r["changes"],
    note: r["note"] as string,
    actor_id: (r["actor_id"] as string | null) ?? null,
    created_at: r["created_at"] as string,
  }));
  const result = pagedFrom(Page.fromRows(items, page, (r) => intValue(r.revision)));
  return json(c, { items: result.items.map(serializeRevision), next_cursor: result.next_cursor });
}

/** `GET /api/v1/platform/apis/{slug}/openapi.json` (`platform.apis.openapi`): the OpenAPI document of its routes. */
export async function openapi(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  mayRead(actor, slug);
  const api = await detail(state.db().pool(), slug);
  return json(c, document([[api.slug, api.spec]]));
}

/** `GET /api/v1/platform/apis/{slug}/types.ts` (`platform.apis.types`): TypeScript types of its records and bodies. */
export async function types(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  mayRead(actor, slug);
  const api = await detail(state.db().pool(), slug);
  return new Response(typescript(api.slug, api.spec), {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * The document last made, with the slugs and spec texts it was made from.
 * The merged description is read on every MCP call, so the document is made again only when a live API changed.
 */
let made: { key: string; doc: OpenApi } | null = null;

/**
 * The `OpenAPI` document of every live config API.
 * Callers copy what they keep (`mergeOpenApi` does), since the same document comes back until an API changes.
 */
export async function liveDocument(state: AppState): Promise<OpenApi> {
  const rows = await run(
    state.db().pool(),
    "SELECT slug, spec::text AS spec FROM omz.platform_apis WHERE status = 'live' ORDER BY slug",
  );
  const key = JSON.stringify(rows.map((r) => [r["slug"], r["spec"]]));
  if (made?.key === key) return made.doc;
  const apis = rows.map((r): [string, ApiSpec] => [
    r["slug"] as string,
    storedSpec(parseJsonLossless(r["spec"] as string)),
  ]);
  made = { key, doc: document(apis) };
  return made.doc;
}
