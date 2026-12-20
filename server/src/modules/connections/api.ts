// Handles the service catalogue, access requests, grants, approvals, and call log.
// The router also mounts the proxy handlers from proxy.ts.

import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  type AppState,
  actorOf,
  audit,
  type Executor,
  jsonBody,
  logger,
  newId,
  OmzError,
  type OmzEnv,
  one,
  optional,
  pathParam,
  pathUuid,
  queryParams,
  sortKeys,
  toDbPrecision,
} from "../../core/index.ts";
import { effectiveLevel, groupIds, isApprover, requirePerson } from "./access.ts";
import { encryptSecret } from "./crypto.ts";
import {
  invalidDatabaseValue,
  invalidReason,
  invalidSecret,
  invalidStatus,
  noSecretAuth,
  requestDecided,
} from "./errors.ts";
import * as notices from "./notices.ts";
import { proxyPath, proxyRoot, proxyTool } from "./proxy.ts";
import type { CallRow, ConnectionRow, GrantRow, RequestRow } from "./rows.ts";
import {
  type AccessGrant,
  AccessLevel,
  type AccessRequest,
  ApprovalInput,
  type Approver,
  type ApproverPage,
  ApproverSet,
  AuthKind,
  type CallEntry,
  type CallPage,
  type ConnectionCatalog,
  ConnectionInput,
  type ConnectionSummary,
  GrantInput,
  type GrantPage,
  type MyAccess,
  type MyAccessPage,
  RequestFilter,
  RequestInput,
  type RequestPage,
  SecretInput,
  TargetKind,
} from "./types.ts";
import { validateConnection } from "./validation.ts";

const log = logger("omz_connections::api");

/**
 * The module's routes. The server matches paths like axum's matchit: a static segment beats `{slug}` regardless of registration order.
 * Unsupported methods on known paths receive 405 with axum's `Allow` header.
 * The tests' registration-ordered `moduleApp` also resolves static paths first.
 */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const base = "/api/v1/connections";

  app.get(base, (c) => listConnections(state, c));
  app.post(base, (c) => createConnection(state, c));
  app.get(`${base}/requests`, (c) => listRequests(state, c));
  app.post(`${base}/requests`, (c) => createRequest(state, c));
  app.get(`${base}/grants`, (c) => listGrants(state, c));
  app.post(`${base}/grants`, (c) => createGrant(state, c));
  app.get(`${base}/my-access`, (c) => myAccess(state, c));
  app.get(`${base}/call-log`, (c) => callLog(state, c));
  app.post(`${base}/requests/:id/approve`, (c) => approveRequest(state, c));
  app.post(`${base}/requests/:id/deny`, (c) => denyRequest(state, c));
  app.delete(`${base}/requests/:id`, (c) => withdrawRequest(state, c));
  app.delete(`${base}/grants/:id`, (c) => revokeGrant(state, c));
  app.get(`${base}/:slug`, (c) => getConnection(state, c));
  app.put(`${base}/:slug`, (c) => updateConnection(state, c));
  app.delete(`${base}/:slug`, (c) => deleteConnection(state, c));
  app.put(`${base}/:slug/secret`, (c) => setSecret(state, c));
  app.get(`${base}/:slug/approvers`, (c) => listApprovers(state, c));
  app.put(`${base}/:slug/approvers`, (c) => setApprovers(state, c));
  app.all(`${base}/:slug/proxy`, (c) => proxyRoot(state, c));
  app.all(`${base}/:slug/proxy/:path{.+}`, (c) => proxyPath(state, c));
  app.post(`${base}/:slug/proxy-call`, (c) => proxyTool(state, c));

  return app;
}

type C = Context<OmzEnv>;

const CONNECTION_COLUMNS = "id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext";

/** `connections.list`: the service catalogue and the caller's access. */
export async function listConnections(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require("connections:read");
  const rows = await state
    .db()
    .sql.unsafe<ConnectionRow[]>(
      "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext " +
        "FROM omz.connections ORDER BY name, slug",
    );
  const items: ConnectionSummary[] = [];
  for (const row of rows) {
    items.push(await summary(state, actor, row));
  }
  const catalog: ConnectionCatalog = {
    items,
    next_cursor: null,
    can_admin: actor.can("connections:admin"),
  };
  return c.json(catalog);
}

/** `connections.get`: service metadata without its secret. */
export async function getConnection(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  actor.require("connections:read");
  const row = await findConnection(state, slug);
  return c.json(await summary(state, actor, row));
}

/** `connections.create`: a new service catalogue entry. */
export async function createConnection(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, ConnectionInput);
  actor.require("connections:admin");
  const creator = requirePerson(actor);
  validateConnection(input);
  const id = newId();
  const row = await state.db().sql.begin(async (tx) => {
    const created = one(
      await tx.unsafe<ConnectionRow[]>(
        "INSERT INTO omz.connections " +
          "(id, name, slug, description, base_url, auth_kind, auth_parameter, created_by) " +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8) " +
          `RETURNING ${CONNECTION_COLUMNS}`,
        [
          id,
          input.name,
          input.slug,
          input.description,
          input.base_url,
          AuthKind.asStr(input.auth_kind),
          input.auth_parameter ?? null,
          creator,
        ],
      ),
    );
    await audit.record(
      tx,
      actor,
      "connections.create",
      `connection:${created.slug}`,
      sortKeys({ name: created.name, auth_kind: created.auth_kind }),
    );
    return created;
  });
  return c.json(await summary(state, actor, row), 201);
}

/** `connections.update`: service metadata. Switching to `none` drops the stored secret. */
export async function updateConnection(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input = await jsonBody(c, ConnectionInput);
  actor.require("connections:admin");
  validateConnection(input);
  const current = await findConnection(state, slug);
  const row = await state.db().sql.begin(async (tx) => {
    const updated = one(
      await tx.unsafe<ConnectionRow[]>(
        "UPDATE omz.connections SET name = $2, slug = $3, description = $4, base_url = $5, " +
          "auth_kind = $6, auth_parameter = $7, " +
          "secret_ciphertext = CASE WHEN $6 = 'none' THEN NULL ELSE secret_ciphertext END, " +
          "updated_at = now() WHERE id = $1 " +
          `RETURNING ${CONNECTION_COLUMNS}`,
        [
          current.id,
          input.name,
          input.slug,
          input.description,
          input.base_url,
          AuthKind.asStr(input.auth_kind),
          input.auth_parameter ?? null,
        ],
      ),
    );
    await audit.record(
      tx,
      actor,
      "connections.update",
      `connection:${updated.slug}`,
      sortKeys({ name: updated.name, auth_kind: updated.auth_kind }),
    );
    return updated;
  });
  return c.json(await summary(state, actor, row));
}

/** `connections.delete`: removes a service from the catalogue. */
export async function deleteConnection(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  actor.require("connections:admin");
  const connection = await findConnection(state, slug);
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.connections WHERE id = $1", [connection.id]);
    await audit.record(tx, actor, "connections.delete", `connection:${connection.slug}`, {
      name: connection.name,
    });
  });
  return c.body(null, 204);
}

/** The answer of `connections.secret_set`. */
export interface SecretResult {
  secret_set: boolean;
}

/** `connections.secret_set`: replaces the encrypted upstream secret. */
export async function setSecret(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input = await jsonBody(c, SecretInput);
  actor.require("connections:admin");
  if (input.secret === "") throw invalidSecret();
  const connection = await findConnection(state, slug);
  if (connection.auth_kind === AuthKind.asStr("none")) throw noSecretAuth();
  const ciphertext = await encryptSecret(state, input.secret);
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe("UPDATE omz.connections SET secret_ciphertext = $2, updated_at = now() WHERE id = $1", [
      connection.id,
      Buffer.from(ciphertext),
    ]);
    await audit.record(tx, actor, "connections.secret.set", `connection:${connection.slug}`, { secret_set: true });
  });
  const result: SecretResult = { secret_set: true };
  return c.json(result);
}

/** `connections.approvers_list`: people and groups allowed to approve requests. */
export async function listApprovers(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  actor.require("connections:admin");
  const connection = await findConnection(state, slug);
  const rows = await state
    .db()
    .sql.unsafe<{ target_kind: string; target_id: string }[]>(
      "SELECT target_kind, target_id FROM omz.connections_approvers " +
        "WHERE connection_id = $1 ORDER BY target_kind, target_id",
      [connection.id],
    );
  const items: Approver[] = rows.map((row) => ({ target_kind: targetKind(row.target_kind), target_id: row.target_id }));
  const page: ApproverPage = { items, next_cursor: null };
  return c.json(page);
}

/** `connections.approvers_set`: replaces the approvers of a service. */
export async function setApprovers(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const set = await jsonBody(c, ApproverSet);
  actor.require("connections:admin");
  const connection = await findConnection(state, slug);
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.connections_approvers WHERE connection_id = $1", [connection.id]);
    for (const person of set.people) {
      await insertApprover(tx, connection.id, "person", person);
    }
    for (const group of set.groups) {
      await insertApprover(tx, connection.id, "group", group);
    }
    await audit.record(
      tx,
      actor,
      "connections.approvers.set",
      `connection:${connection.slug}`,
      sortKeys({ people: set.people, groups: set.groups }),
    );
  });
  const items: Approver[] = [
    ...set.people.map((target_id): Approver => ({ target_kind: "person", target_id })),
    ...set.groups.map((target_id): Approver => ({ target_kind: "group", target_id })),
  ];
  const page: ApproverPage = { items, next_cursor: null };
  return c.json(page);
}

/** `str::trim().is_empty()`. */
function blank(text: string): boolean {
  return text.trim() === "";
}

const REQUEST_RETURNING =
  "RETURNING id, requester, connection_id, " +
  "(SELECT slug FROM omz.connections WHERE id = connection_id) AS connection_slug, " +
  "level, reason, status, decided_by, created_at, decided_at";

/** `connections.request_access`: asks for access to a service and tells whoever decides. */
export async function createRequest(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, RequestInput);
  actor.require("connections:read");
  const requester = requirePerson(actor);
  if (blank(input.reason) || Buffer.byteLength(input.reason, "utf8") > 2000) throw invalidReason();
  const connection = await findConnection(state, input.connection_slug);
  const id = newId();
  const row = await state.db().sql.begin(async (tx) => {
    const created = one(
      await tx.unsafe<RequestRow[]>(
        "INSERT INTO omz.connections_requests " +
          "(id, requester, connection_id, level, reason, status) " +
          "VALUES ($1, $2, $3, $4, $5, 'pending') " +
          "RETURNING id, requester, connection_id, " +
          "(SELECT slug FROM omz.connections WHERE id = $3) AS connection_slug, " +
          "level, reason, status, decided_by, created_at, decided_at",
        [id, requester, connection.id, AccessLevel.asStr(input.level), input.reason],
      ),
    );
    await audit.record(
      tx,
      actor,
      "connections.request.create",
      `request:${id}`,
      sortKeys({ connection: connection.slug, level: input.level, reason: input.reason }),
    );
    return created;
  });
  await notices.requested(state, row);
  return c.json(requestData(row, "requester", requester), 201);
}

/** `connections.requests_list`: requests the caller made or may decide on, newest first. */
export async function listRequests(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const filter = queryParams(c, RequestFilter);
  actor.require("connections:read");
  const status = filter.status ?? null;
  if (status !== null && status !== "pending" && status !== "approved" && status !== "denied") {
    throw invalidStatus();
  }
  const requester = actor.person();
  const rows = await state
    .db()
    .sql.unsafe<RequestRow[]>(
      "SELECT r.id, r.requester, r.connection_id, c.slug AS connection_slug, " +
        "r.level, r.reason, r.status, r.decided_by, r.created_at, r.decided_at " +
        "FROM omz.connections_requests r JOIN omz.connections c ON c.id = r.connection_id " +
        "WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200",
      [status],
    );
  const items: AccessRequest[] = [];
  for (const row of rows) {
    const canDecide = await isApprover(state, actor, row.connection_id);
    if (requester === row.requester || canDecide) {
      items.push(requestData(row, canDecide ? "approver" : "requester", requester));
    }
  }
  const page: RequestPage = { items, next_cursor: null };
  return c.json(page);
}

/** A `DateTime<Utc>` as sqlx binds it: whole microseconds, truncated. */
function dbTime(at: string | null): string | null {
  return at === null ? null : toDbPrecision(at);
}

/** `connections.request_approve`: approves a pending request and creates its grant. */
export async function approveRequest(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const id = pathUuid(c, "id");
  const input = await jsonBody(c, ApprovalInput);
  actor.require("connections:read");
  const request = await findRequest(state, id);
  if (request.status !== "pending") throw requestDecided();
  if (!(await isApprover(state, actor, request.connection_id))) {
    throw OmzError.forbidden("connections:approve");
  }
  const decider = requirePerson(actor);
  // `unwrap_or` evaluates the stored level even when the body names one.
  const stored = accessLevel(request.level);
  const level = input.level ?? stored;
  const expiresAt = input.expires_at ?? null;
  const grantId = newId();
  const updated = await state.db().sql.begin(async (tx) => {
    const row = one(
      await tx.unsafe<RequestRow[]>(
        "UPDATE omz.connections_requests SET status = 'approved', decided_by = $2, " +
          "decided_at = now(), level = $3 WHERE id = $1 AND status = 'pending' " +
          REQUEST_RETURNING,
        [id, decider, AccessLevel.asStr(level)],
      ),
    );
    await tx.unsafe(
      "INSERT INTO omz.connections_grants " +
        "(id, connection_id, target_kind, target_id, level, expires_at, created_by) " +
        "VALUES ($1, $2, 'person', $3, $4, $5, $6)",
      [grantId, request.connection_id, request.requester, AccessLevel.asStr(level), dbTime(expiresAt), decider],
    );
    await audit.record(
      tx,
      actor,
      "connections.request.approve",
      `request:${id}`,
      sortKeys({ level, expires_at: expiresAt, grant_id: grantId }),
    );
    return row;
  });
  await notices.decided(state, updated, decider);
  return c.json(requestData(updated, "approver", decider));
}

/** `connections.request_deny`: denies a pending request. */
export async function denyRequest(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const id = pathUuid(c, "id");
  actor.require("connections:read");
  const request = await findRequest(state, id);
  if (request.status !== "pending") throw requestDecided();
  if (!(await isApprover(state, actor, request.connection_id))) {
    throw OmzError.forbidden("connections:approve");
  }
  const decider = requirePerson(actor);
  const updated = await state.db().sql.begin(async (tx) => {
    const row = one(
      await tx.unsafe<RequestRow[]>(
        "UPDATE omz.connections_requests SET status = 'denied', decided_by = $2, decided_at = now() " +
          "WHERE id = $1 AND status = 'pending' " +
          REQUEST_RETURNING,
        [id, decider],
      ),
    );
    await audit.record(
      tx,
      actor,
      "connections.request.deny",
      `request:${id}`,
      sortKeys({ requester: request.requester, connection: request.connection_slug }),
    );
    return row;
  });
  await notices.decided(state, updated, decider);
  return c.json(requestData(updated, "approver", decider));
}

/** `connections.request_withdraw`: the requester withdraws their own pending request; anyone else gets 404. */
export async function withdrawRequest(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const id = pathUuid(c, "id");
  actor.require("connections:read");
  const requester = requirePerson(actor);
  const request = await findRequest(state, id);
  if (request.requester !== requester) throw OmzError.notFound("access request");
  if (request.status !== "pending") throw requestDecided();
  await state.db().sql.begin(async (tx) => {
    const gone = await tx.unsafe(
      "DELETE FROM omz.connections_requests WHERE id = $1 AND requester = $2 AND status = 'pending'",
      [id, requester],
    );
    if (gone.count === 0) throw requestDecided();
    await audit.record(
      tx,
      actor,
      "connections.request.withdraw",
      `request:${id}`,
      sortKeys({ connection: request.connection_slug, level: request.level }),
    );
  });
  return c.body(null, 204);
}

/** `Query<GrantFilter>`: `connection_slug: Option<String>`. */
export const GrantFilter = z
  .object({ connection_slug: z.string().nullish().openapi({ param: { description: "Filter by service slug" } }) })
  .meta({ serde: { name: "GrantFilter" } });

/** `connections.grants_list`: grants the caller holds or may revoke, newest first. */
export async function listGrants(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const filter = queryParams(c, GrantFilter);
  actor.require("connections:read");
  const person = actor.person();
  const groups = person === undefined ? [] : await groupIds(state, person);
  const rows = await state
    .db()
    .sql.unsafe<GrantRow[]>(
      "SELECT g.id, g.connection_id, c.slug AS connection_slug, g.target_kind, " +
        "g.target_id, g.level, g.expires_at, g.created_at, g.revoked_at " +
        "FROM omz.connections_grants g JOIN omz.connections c ON c.id = g.connection_id " +
        "WHERE ($1::text IS NULL OR c.slug = $1) ORDER BY g.created_at DESC LIMIT 500",
      [filter.connection_slug ?? null],
    );
  const items: AccessGrant[] = [];
  for (const row of rows) {
    const canDecide = await isApprover(state, actor, row.connection_id);
    const belongs =
      targetKind(row.target_kind) === "person" ? person === row.target_id : groups.includes(row.target_id);
    if (canDecide || belongs) {
      items.push(grantData(row, canDecide ? "approver" : "owner"));
    }
  }
  const page: GrantPage = { items, next_cursor: null };
  return c.json(page);
}

/** `connections.grant_create`: grants access directly to a person or group. */
export async function createGrant(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, GrantInput);
  actor.require("connections:read");
  const connection = await findConnection(state, input.connection_slug);
  if (!(await isApprover(state, actor, connection.id))) {
    throw OmzError.forbidden("connections:approve");
  }
  const creator = requirePerson(actor);
  const expiresAt = input.expires_at ?? null;
  const id = newId();
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe(
      "INSERT INTO omz.connections_grants " +
        "(id, connection_id, target_kind, target_id, level, expires_at, created_by) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        id,
        connection.id,
        TargetKind.asStr(input.target_kind),
        input.target_id,
        AccessLevel.asStr(input.level),
        dbTime(expiresAt),
        creator,
      ],
    );
    await audit.record(
      tx,
      actor,
      "connections.grant.create",
      `grant:${id}`,
      sortKeys({
        connection: connection.slug,
        target_kind: input.target_kind,
        target_id: input.target_id,
        level: input.level,
        expires_at: expiresAt,
      }),
    );
  });
  const row = await findGrant(state, id);
  return c.json(grantData(row, "approver"), 201);
}

/** `connections.grant_revoke`: revokes an access grant (again is a no-op). */
export async function revokeGrant(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  const id = pathUuid(c, "id");
  actor.require("connections:read");
  const grant = await findGrant(state, id);
  if (!(await isApprover(state, actor, grant.connection_id))) {
    throw OmzError.forbidden("connections:approve");
  }
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe("UPDATE omz.connections_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]);
    await audit.record(
      tx,
      actor,
      "connections.grant.revoke",
      `grant:${id}`,
      sortKeys({ connection: grant.connection_slug, target_id: grant.target_id }),
    );
  });
  return c.body(null, 204);
}

interface MyAccessRow {
  connection_id: string;
  connection_slug: string;
  connection_name: string;
  level: string;
  expires_at: string | null;
}

/** `connections.my_access`: the caller's active access per service; a write grant wins over read. */
export async function myAccess(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require("connections:read");
  const person = requirePerson(actor);
  const groups = await groupIds(state, person);
  const rows = await state
    .db()
    .sql.unsafe<MyAccessRow[]>(
      "SELECT c.id AS connection_id, c.slug AS connection_slug, c.name AS connection_name, " +
        "g.level, g.expires_at FROM omz.connections_grants g " +
        "JOIN omz.connections c ON c.id = g.connection_id " +
        "WHERE g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now()) " +
        "AND ((g.target_kind = 'person' AND g.target_id = $1) " +
        "OR (g.target_kind = 'group' AND g.target_id = ANY($2))) " +
        "ORDER BY c.name, g.level",
      [person, groups as never],
    );
  const items: MyAccess[] = [];
  for (const row of rows) {
    const level = accessLevel(row.level);
    const existing = items.find((entry) => entry.connection_id === row.connection_id);
    if (existing !== undefined) {
      if (level === "write") {
        existing.level = level;
        existing.expires_at = row.expires_at;
      }
    } else {
      items.push({
        connection_id: row.connection_id,
        connection_slug: row.connection_slug,
        connection_name: row.connection_name,
        level,
        expires_at: row.expires_at,
      });
    }
  }
  const page: MyAccessPage = { items, next_cursor: null };
  return c.json(page);
}

/** `connections.call_log`: the latest 500 proxy calls, newest first. */
export async function callLog(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require("connections:admin");
  const rows = await state
    .db()
    .sql.unsafe<CallRow[]>(
      "SELECT actor_id, connection_slug, method, path, status, duration_ms, created_at " +
        "FROM omz.connections_calls ORDER BY created_at DESC LIMIT 500",
    );
  const items: CallEntry[] = rows.map((row) => {
    // `u16::try_from(i32)`.
    if (!Number.isInteger(row.status) || row.status < 0 || row.status > 65535) {
      log.error("invalid connection call status", { error: `TryFromIntError(()) for ${row.status}` });
      throw invalidStatus();
    }
    return {
      actor_id: row.actor_id,
      connection_slug: row.connection_slug,
      method: row.method,
      path: row.path,
      status: row.status,
      duration_ms: row.duration_ms,
      created_at: row.created_at,
    };
  });
  const page: CallPage = { items, next_cursor: null };
  return c.json(page);
}

/** The catalogue entry with `slug`, or 404 `connection not found`. */
export async function findConnection(state: AppState, slug: string): Promise<ConnectionRow> {
  const row = optional(
    await state
      .db()
      .sql.unsafe<ConnectionRow[]>(
        "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext " +
          "FROM omz.connections WHERE slug = $1",
        [slug],
      ),
  );
  if (row === undefined) throw OmzError.notFound("connection");
  return row;
}

async function summary(state: AppState, actor: Actor, row: ConnectionRow): Promise<ConnectionSummary> {
  const kind = authKind(row.auth_kind);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    base_url: row.base_url,
    auth_kind: kind,
    auth_parameter: row.auth_parameter,
    secret_set: row.secret_ciphertext !== null,
    my_access: await effectiveLevel(state, actor, row.id),
  };
}

async function findRequest(state: AppState, id: string): Promise<RequestRow> {
  const row = optional(
    await state
      .db()
      .sql.unsafe<RequestRow[]>(
        "SELECT r.id, r.requester, r.connection_id, c.slug AS connection_slug, " +
          "r.level, r.reason, r.status, r.decided_by, r.created_at, r.decided_at " +
          "FROM omz.connections_requests r JOIN omz.connections c ON c.id = r.connection_id " +
          "WHERE r.id = $1",
        [id],
      ),
  );
  if (row === undefined) throw OmzError.notFound("access request");
  return row;
}

type RequestVisibility = "requester" | "approver";

function requestData(row: RequestRow, visibility: RequestVisibility, caller: string | undefined): AccessRequest {
  const canWithdraw = caller === row.requester && row.status === "pending";
  return {
    id: row.id,
    requester: row.requester,
    connection_id: row.connection_id,
    connection_slug: row.connection_slug,
    level: accessLevel(row.level),
    reason: row.reason,
    status: row.status,
    decided_by: row.decided_by,
    created_at: row.created_at,
    decided_at: row.decided_at,
    can_decide: visibility === "approver",
    can_withdraw: canWithdraw,
  };
}

async function findGrant(state: AppState, id: string): Promise<GrantRow> {
  const row = optional(
    await state
      .db()
      .sql.unsafe<GrantRow[]>(
        "SELECT g.id, g.connection_id, c.slug AS connection_slug, g.target_kind, " +
          "g.target_id, g.level, g.expires_at, g.created_at, g.revoked_at " +
          "FROM omz.connections_grants g JOIN omz.connections c ON c.id = g.connection_id " +
          "WHERE g.id = $1",
        [id],
      ),
  );
  if (row === undefined) throw OmzError.notFound("access grant");
  return row;
}

type GrantVisibility = "owner" | "approver";

function grantData(row: GrantRow, visibility: GrantVisibility): AccessGrant {
  return {
    id: row.id,
    connection_id: row.connection_id,
    connection_slug: row.connection_slug,
    target_kind: targetKind(row.target_kind),
    target_id: row.target_id,
    level: accessLevel(row.level),
    expires_at: row.expires_at,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    can_revoke: visibility === "approver",
  };
}

function authKind(kind: string): AuthKind {
  if ((AuthKind.ALL as readonly string[]).includes(kind)) return kind as AuthKind;
  throw invalidDatabaseValue("authentication kind");
}

function accessLevel(level: string): AccessLevel {
  if (level === "read" || level === "write") return level;
  throw invalidDatabaseValue("access level");
}

function targetKind(kind: string): TargetKind {
  if (kind === "person" || kind === "group") return kind;
  throw invalidDatabaseValue("grant target");
}

async function insertApprover(tx: Executor, connectionId: string, kind: TargetKind, targetId: string): Promise<void> {
  await tx.unsafe(
    "INSERT INTO omz.connections_approvers (connection_id, target_kind, target_id) " +
      "VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [connectionId, TargetKind.asStr(kind), targetId],
  );
}
