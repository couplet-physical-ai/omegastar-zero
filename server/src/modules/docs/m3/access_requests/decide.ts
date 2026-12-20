/**
 * Deciding: only pending requests, only by an admin of the page.
 * A grant puts the requester's person key into the page's governing access list,
 * closes the request and tells the requester, all in one transaction.
 */

import { type AppState, OmzError, sortKeys } from "../../../../core/index.ts";

import { type Caller, Level } from "../../caller.ts";
import { holdForChange, page as pageAccess, type PageAccess, pageForUpdateIn, pageIn } from "../../db/acl.ts";
import { replace } from "../../db/grants.ts";
import { audit as dbAudit, begin, type Tx } from "../../db/index.ts";
import { personKey } from "../../principals.ts";
import { announce, insertIn, Kind, Outgoing, prepareDeferred } from "../notify/index.ts";

import { type AccessRequest, notFound, read, STALE_INACTIVE, STALE_MOVED } from "./index.ts";

interface Request {
  page_id: string;
  space_id: string;
  person_id: string;
  level: number;
  status: string;
}

function decided(): OmzError {
  return OmzError.domain(
    409,
    "docs_request_decided",
    "this access request was already decided",
    "Re-read GET /api/v1/docs/access-requests?status=all; only pending requests can be decided.",
  );
}

function stale(hint: string): OmzError {
  return OmzError.domain(409, "docs_request_stale", "this access request no longer applies", hint);
}

/** The request and the caller's admin access to its page; a request on a page they cannot view is 404. */
async function ready(state: AppState, caller: Caller, id: string): Promise<[Request, PageAccess]> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT page_id, space_id, person_id, level, status FROM omz.docs_access_requests WHERE id = $1",
      [id],
    )
    .values()) as unknown as [string | null, string, string, number, string][];
  const row = rows[0];
  if (row === undefined || row[0] === null) {
    throw notFound();
  }
  const [page_id, space_id, person_id, level, status] = row;
  let access: PageAccess;
  try {
    access = await pageAccess(state, caller, page_id);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") {
      throw notFound();
    }
    throw error;
  }
  access.require(Level.Admin);
  const request: Request = { page_id, space_id, person_id, level: Number(level), status };
  if (request.status !== "pending") {
    throw decided();
  }
  return [request, access];
}

async function close(tx: Tx, caller: Caller, id: string, status: string, level: Level): Promise<void> {
  const done = await tx.unsafe(
    "UPDATE omz.docs_access_requests SET status = $2, level = $3, decided_by = $4 " +
      "WHERE id = $1 AND status = 'pending'",
    [id, status, Level.rank(level), caller.personId()],
  );
  if (done.count === 0) {
    throw decided();
  }
}

async function audit(
  tx: Tx,
  caller: Caller,
  action: string,
  id: string,
  [page, level]: [string, Level],
): Promise<void> {
  const data = sortKeys({ page_id: page, level: Level.name(level) });
  await dbAudit(tx, caller, action, `access_request:${id}`, data);
}

/** A request whose page left its space, or whose requester left, is stale. */
async function stillApplies(state: AppState, request: Request, access: PageAccess): Promise<void> {
  if (access.space_id !== request.space_id) {
    throw stale(STALE_MOVED);
  }
  const rows = (await state
    .db()
    .sql.unsafe("SELECT active FROM omz.people WHERE id = $1", [request.person_id])
    .values()) as unknown as [boolean][];
  const active = rows[0]?.[0];
  if (active !== true) {
    throw stale(STALE_INACTIVE);
  }
}

/** `list` with `person` at `level` at least. */
export function withPerson(list: [string, Level][], person: string, level: Level): void {
  const key = personKey(person);
  const found = list.find(([principal]) => principal === key);
  if (found !== undefined) {
    if (Level.rank(level) > Level.rank(found[1])) {
      found[1] = level;
    }
  } else {
    list.push([key, level]);
  }
}

/** `POST /access-requests/{id}/grant`. */
export async function grant(
  state: AppState,
  caller: Caller,
  id: string,
  wanted: Level | null,
): Promise<AccessRequest> {
  const [request, access] = await ready(state, caller, id);
  const level: Level = wanted ?? Level.fromRank(request.level) ?? Level.View;
  if (level === Level.Admin) {
    throw OmzError.badRequest("bad_request", "level is view, comment or edit");
  }
  await stillApplies(state, request, access);
  const told = Outgoing.new(request.person_id, Kind.AccessGranted, request.page_id);
  told.data["level"] = Level.name(level);
  told.data["request_id"] = id;
  const plan = await prepareDeferred(state, [caller.personId()], [told]);
  const sent = await begin(state, async (tx) => {
    const held = await pageForUpdateIn(tx, caller, request.page_id);
    held.require(Level.Admin);
    if (held.space_id !== request.space_id) {
      throw stale(STALE_MOVED);
    }
    await holdForChange(tx, held.acl_id);
    const rows = (await tx
      .unsafe("SELECT principal, level FROM omz.docs_acl_grants WHERE acl_id = $1 ORDER BY principal", [held.acl_id])
      .values()) as unknown as [string, number][];
    const list: [string, Level][] = [];
    for (const [principal, rank] of rows) {
      const known = Level.fromRank(Number(rank));
      if (known !== null && known !== undefined) {
        list.push([principal, known]);
      }
    }
    withPerson(list, request.person_id, level);
    await replace(tx, held.acl_id, list, caller.personId());
    await close(tx, caller, id, "granted", level);
    const out = await insertIn(tx, caller, plan);
    await audit(tx, caller, "doc_access_request.granted", id, [request.page_id, level]);
    return out;
  });
  await announce(state, caller.personId(), sent);
  return read(state, id);
}

/** `POST /access-requests/{id}/deny`. */
export async function deny(state: AppState, caller: Caller, id: string): Promise<AccessRequest> {
  const [request] = await ready(state, caller, id);
  const level: Level = Level.fromRank(request.level) ?? Level.View;
  await begin(state, async (tx) => {
    (await pageIn(tx, caller, request.page_id)).require(Level.Admin);
    await close(tx, caller, id, "denied", level);
    await audit(tx, caller, "doc_access_request.denied", id, [request.page_id, level]);
  });
  return read(state, id);
}
