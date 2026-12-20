/**
 * Asking: one pending request per person and page, its level and message updated by a new ask; the page's
 * admins hear about it. A missing, hidden, personal or trashed page, or a level already held, does nothing.
 */

import { type AppState, OmzError, sortKeys } from "../../../../core/index.ts";

import { type Caller, Level } from "../../caller.ts";
import { page as pageAccess } from "../../db/acl.ts";
import { audit, begin } from "../../db/index.ts";
import { excerpt as excerptOf, Kind, Outgoing, send } from "../notify/index.ts";

import { type AskIn, MAX_MESSAGE_CHARS } from "./index.ts";

interface Target {
  space_id: string;
  acl_id: string;
  space_acl: string;
}

/** `POST /pages/{id}/access-requests`. */
export async function ask(state: AppState, caller: Caller, page: string, input: AskIn): Promise<void> {
  if (input.level === Level.Admin) {
    throw bad("level is view, comment or edit");
  }
  const message = input.message.trim();
  if (Array.from(message).length > MAX_MESSAGE_CHARS) {
    throw bad("message is at most 1000 characters");
  }
  const found = await target(state, page);
  if (found === null) {
    return;
  }
  let held: Level | null;
  try {
    held = (await pageAccess(state, caller, page)).level;
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") {
      held = null;
    } else {
      throw error;
    }
  }
  if (held !== null && Level.rank(held) >= Level.rank(input.level)) {
    return;
  }
  const id = await begin(state, async (tx) => {
    const rows = (await tx
      .unsafe(
        "INSERT INTO omz.docs_access_requests (page_id, space_id, person_id, level, message) " +
          "VALUES ($1, $2, $3, $4, $5) " +
          "ON CONFLICT (page_id, person_id) WHERE status = 'pending' " +
          "DO UPDATE SET level = EXCLUDED.level, message = EXCLUDED.message RETURNING id",
        [page, found.space_id, caller.personId(), Level.rank(input.level), message],
      )
      .values()) as unknown as [string][];
    const created = String(rows[0]?.[0]);
    const data = sortKeys({ page_id: page, level: Level.name(input.level) });
    await audit(tx, caller, "doc_access_request.created", `access_request:${created}`, data);
    return created;
  });
  const admins = await adminsOf(state, found);
  const excerpt = excerptOf(message);
  const items = admins.map((admin) => {
    const item = Outgoing.new(admin, Kind.AccessRequest, page);
    item.excerpt = excerpt;
    item.data["request_id"] = id;
    item.data["level"] = Level.name(input.level);
    return item;
  });
  await send(state, caller, items);
}

function bad(message: string): OmzError {
  return OmzError.badRequest("bad_request", message);
}

/** The page in a shared space, not trashed, whoever asks. */
async function target(state: AppState, page: string): Promise<Target | null> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT p.space_id, p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
        "WHERE p.id = $1 AND p.deleted_at IS NULL AND s.deleted_at IS NULL AND s.shared",
      [page],
    )
    .values()) as unknown as [string, string, string][];
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const [space_id, acl_id, space_acl] = row;
  return { space_id, acl_id, space_acl };
}

/** Active people the page's or its space's access list names by person key at admin level. */
async function adminsOf(state: AppState, found: Target): Promise<string[]> {
  const rows = (await state
    .db()
    .sql.unsafe(
      "SELECT DISTINCT x.id FROM omz.docs_acl_grants g JOIN omz.people x ON x.id = omz.docs_principal_id(g.principal) " +
        "WHERE g.acl_id = ANY($1) AND g.principal LIKE 'person:%' AND g.level = 4 AND x.active ORDER BY x.id",
      [[found.acl_id, found.space_acl]],
    )
    .values()) as unknown as [string][];
  return rows.map(([id]) => id);
}
