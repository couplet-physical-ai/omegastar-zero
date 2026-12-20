// GET /api/v1/audit: the audit log, newest first, for admins.

import { Hono, type Context } from "hono";
import { z } from "zod";

import { type AppState, type Executor, ListQuery, type OmzEnv, OmzError, Page, actorOf } from "../../core/index.ts";

/** Lets a caller read the audit log. Admins hold it. */
export const READ = "audit:read";

/** One audit log entry as the API returns it. */
export interface AuditEntry {
  id: string;
  at: string;
  actor_kind: string;
  actor_id: string | null;
  action: string;
  target: string;
  data: unknown;
}

type Params = NonNullable<Parameters<Executor["unsafe"]>[1]>;

const CursorKey = z.tuple([z.string(), z.uuid()]);
const Time = z.iso.datetime({ offset: true });

// `at` as RFC 3339 in UTC with microseconds, so the cursor keeps the stored precision.
const COLUMNS =
  "id::text AS id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at, actor_kind, " +
  "actor_id::text AS actor_id, action, target, data";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/audit", (c) => list(c, state));
  return app;
}

function text(c: Context<OmzEnv>, name: string): string | undefined {
  const value = c.req.query(name);
  return value === undefined || value === "" ? undefined : value;
}

/** The WHERE clause of the filters, with their values pushed onto `params`. */
function filters(c: Context<OmzEnv>, params: Params): string {
  const clauses = ["TRUE"];
  const module = text(c, "module");
  if (module !== undefined) {
    params.push(module);
    clauses.push(`split_part(action, '.', 1) = $${params.length}`);
  }
  const actor = text(c, "actor");
  if (actor !== undefined) {
    if (!z.uuid().safeParse(actor).success) throw OmzError.field("invalid_actor", "actor", "actor is not a UUID");
    params.push(actor);
    clauses.push(`actor_id = $${params.length}::uuid`);
  }
  const action = text(c, "action");
  if (action !== undefined) {
    params.push(action);
    clauses.push(`action = $${params.length}`);
  }
  for (const [name, op] of [["from", ">="], ["to", "<="]] as const) {
    const value = text(c, name);
    if (value === undefined) continue;
    if (!Time.safeParse(value).success) throw OmzError.field("invalid_time", name, `${name} is not an RFC 3339 time`);
    params.push(value);
    clauses.push(`at ${op} $${params.length}::timestamptz`);
  }
  return clauses.join(" AND ");
}

export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  const query = ListQuery.fromQuery(c.req.query());
  const params: Params = [];
  const where = filters(c, params);
  const before = query.cursorKey((value) => CursorKey.parse(value));
  let cursor = "";
  if (before !== undefined) {
    params.push(before[0], before[1]);
    cursor = ` AND (at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(query.fetch());
  const rows = await state
    .db()
    .sql.unsafe<AuditEntry[]>(
      `SELECT ${COLUMNS} FROM omz.audit_log WHERE ${where}${cursor} ORDER BY at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
  const page: Page<AuditEntry> = Page.fromRows([...rows], query, (row): [string, string] => [row.at, row.id]);
  return c.json(page);
}
