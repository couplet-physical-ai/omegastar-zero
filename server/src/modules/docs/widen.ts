/**
 * "Would more people be able to read this?", shared by every path that puts a page's text somewhere else (copy,
 * template from a page). Decided at principal level, so conservative: groups are never expanded.
 */
import { type Executor, OmzError } from "../../core/index.ts";

/** Who can read something: the viewers of an effective access list plus the admins of its space's list. */
export interface Readers {
  acl_id: string;
  space_acl: string;
}

/** Where the text would go: the readers of a list, or everyone (a global template). */
export type Audience = { kind: "Readers"; readers: Readers } | { kind: "Everyone" };

export const Audience = {
  Readers(readers: Readers): Audience {
    return { kind: "Readers", readers };
  },
  Everyone: { kind: "Everyone" } as Audience,
} as const;

/** The principals that could read `to` but not `from`, sorted; empty = no widening. */
export async function added(conn: Executor, from: Readers, to: Audience): Promise<string[]> {
  const [everyone, dst] = to.kind === "Readers" ? [false, to.readers] : [true, from];
  const rows = (await conn.unsafe(
    "WITH src AS ( \
SELECT principal FROM omz.docs_acl_grants WHERE acl_id = $1 \
UNION SELECT principal FROM omz.docs_acl_grants WHERE acl_id = $2 AND level = 4), \
dst AS ( \
SELECT principal FROM omz.docs_acl_grants WHERE NOT $5 AND acl_id = $3 \
UNION SELECT principal FROM omz.docs_acl_grants WHERE NOT $5 AND acl_id = $4 AND level = 4 \
UNION SELECT 'everyone' WHERE $5) \
SELECT principal FROM dst \
WHERE NOT EXISTS (SELECT 1 FROM src WHERE principal = 'everyone') \
AND principal NOT IN (SELECT principal FROM src) \
ORDER BY principal",
    [from.acl_id, from.space_acl, dst.acl_id, dst.space_acl, everyone],
  )) as unknown as { principal: string }[];
  return rows.map((row) => row.principal);
}

/** The readers of page `id` (live or trashed). */
export async function pageReaders(conn: Executor, id: string): Promise<Readers | null> {
  const rows = (await conn.unsafe(
    "SELECT p.acl_id, s.acl_id AS space_acl FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
WHERE p.id = $1",
    [id],
  )) as unknown as Readers[];
  const row = rows[0];
  return row === undefined ? null : { acl_id: row.acl_id, space_acl: row.space_acl };
}

/** The readers of space `id`, who also read its space templates. */
export async function spaceReaders(conn: Executor, id: string): Promise<Readers | null> {
  const rows = (await conn.unsafe("SELECT acl_id, acl_id AS space_acl FROM omz.docs_spaces WHERE id = $1", [
    id,
  ])) as unknown as Readers[];
  const row = rows[0];
  return row === undefined ? null : { acl_id: row.acl_id, space_acl: row.space_acl };
}

/** Which of `from` let fewer principals read than `to`. */
export async function widening(conn: Executor, from: readonly Readers[], to: Audience): Promise<Readers[]> {
  const wide: Readers[] = [];
  for (const r of from) {
    if ((await added(conn, r, to)).length > 0) {
      wide.push(r);
    }
  }
  return wide;
}

/**
 * An admin check is an error, `null` on success, or a function that throws on failure.
 */
export type AdminCheck = OmzError | null | (() => unknown);

function adminResult(admin: AdminCheck): OmzError | null {
  if (typeof admin !== "function") {
    return admin;
  }
  try {
    admin();
    return null;
  } catch (error) {
    return OmzError.from(error);
  }
}

/** `widen: true` answers the caller's `admin` check; without it a widening write is `refused`. */
export function allow(admin: AdminCheck, widens: boolean, widen: boolean, refusal: OmzError): void {
  if (widen) {
    const failed = adminResult(admin);
    if (failed !== null) {
      throw failed;
    }
    return;
  }
  if (widens) {
    throw refusal;
  }
}

/** 409 `code`: the `what` would let more people read the page than the page does. */
export function refused(code: string, what: string, hint: string): OmzError {
  return OmzError.domain(409, code, `this ${what} would let more people read the page than the page does`, hint);
}
