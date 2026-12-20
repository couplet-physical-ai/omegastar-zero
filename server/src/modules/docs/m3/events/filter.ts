/**
 * What a `docs` frame says and who may hear it: the wire objects (never `DocsEvent` itself) and one visibility
 * query per event over every subscriber's principal keys.
 */

import type { Executor } from "../../../../core/index.ts";
import { Level } from "../../caller.ts";
import type { DocsEvent } from "../../events.ts";

/** One `docs` frame's data; a notification never names its person. Keys in serde order, `type` first. */
export type Wire =
  | {
      type: "tree";
      space_id: string;
      space_key: string;
      page_id: string | null;
      op: string;
      tree_rev: number;
    }
  | {
      type: "page";
      page_id: string;
      space_id: string;
      op: string;
      content_rev: number | null;
    }
  | {
      type: "comment";
      page_id: string;
      comment_id: string;
      thread_id: string;
      op: string;
    }
  | {
      type: "notification";
      notification_id: string | null;
      unread_count: number;
    }
  | {
      type: "space";
      space_id: string;
      space_key: string;
      op: string;
    }
  /** Your level on a page or space you were told about changed (`null` = lost). */
  | {
      type: "access";
      page_id: string | null;
      space_id: string | null;
      my_level: Level | null;
    };

/** Who may hear an event. */
export type Target =
  /** Readers who see the page and the space a frame names (each when named), now. */
  | { kind: "Names"; page: string | null; space: string | null }
  /** A `page` frame: its space is the page's own when the frame is sent. */
  | { kind: "PageNow"; page: string }
  | { kind: "Person"; person: string }
  /** A page deleted forever: the streams told about it; `viewers` are the keys that could view it inside the purge. */
  | { kind: "Gone"; page: string; space: string; viewers: readonly string[] };

export const Target = {
  /** A `page` frame's audience once its page's current space `at` is known. */
  resolved(target: Target, at: string | null): Target {
    switch (target.kind) {
      case "PageNow":
        return { kind: "Names", page: target.page, space: at };
      case "Names":
      case "Person":
      case "Gone":
        return target;
    }
  },
} as const;

/** A page or a space a stream may be told about, and later get an `access` frame for. */
export type Item = { kind: "Page"; id: string } | { kind: "Space"; id: string };

export const Item = {
  page(id: string): Item {
    return { kind: "Page", id };
  },

  space(id: string): Item {
    return { kind: "Space", id };
  },

  id(item: Item): string {
    return item.id;
  },

  /** The `access` frame for this item at `level` (`null` = lost): it never names anything else. */
  access(item: Item, level: number | null): Wire {
    const myLevel = level === null ? null : Level.fromRank(level);
    switch (item.kind) {
      case "Page":
        return { type: "access", page_id: item.id, space_id: null, my_level: myLevel };
      case "Space":
        return { type: "access", page_id: null, space_id: item.id, my_level: myLevel };
    }
  },
} as const;

/** The space every stream re-checks its told pages and the space itself in, after an access change or a move. */
export function rechecks(event: DocsEvent): string | null {
  switch (event.type) {
    case "tree":
      return event.op === "access" || event.op === "moved" ? event.space_id : null;
    case "space":
      return event.op === "access" ? event.space_id : null;
    case "page":
    case "comment":
    case "notification":
    case "purged":
      return null;
  }
}

function goneUnseen(page: string, space: string): Target {
  return { kind: "Gone", page, space, viewers: [] };
}

export const Wire = {
  /** A `page` frame names its page's space when it is sent. */
  at(w: Wire, at: string | null): Wire {
    if (w.type === "page" && at !== null) {
      return {
        type: "page",
        page_id: w.page_id,
        space_id: at,
        op: w.op,
        content_rev: w.content_rev,
      };
    }
    return w;
  },
} as const;

/**
 * The event's audience and its wire object. A `deleted` frame without a record of who could view the page gives
 * every stream told about it one bare `access` null (fail closed).
 */
export function wire(event: DocsEvent): [Target, Wire] {
  switch (event.type) {
    case "tree": {
      const { space_id, space_key, page_id, op, tree_rev } = event;
      const target: Target =
        page_id !== null && op === "deleted"
          ? goneUnseen(page_id, space_id)
          : { kind: "Names", page: page_id, space: space_id };
      return [target, { type: "tree", space_id, space_key, page_id, op, tree_rev }];
    }
    case "page": {
      const { page_id, space_id, op, content_rev } = event;
      const target: Target = op === "deleted" ? goneUnseen(page_id, space_id) : { kind: "PageNow", page: page_id };
      return [target, { type: "page", page_id, space_id, op, content_rev }];
    }
    case "comment": {
      const { page_id, comment_id, thread_id, op } = event;
      return [
        { kind: "Names", page: page_id, space: null },
        { type: "comment", page_id, comment_id, thread_id, op },
      ];
    }
    case "notification": {
      const { person_id, notification_id, unread_count } = event;
      return [
        { kind: "Person", person: person_id },
        { type: "notification", notification_id, unread_count },
      ];
    }
    case "space": {
      const { space_id, space_key, op } = event;
      return [
        { kind: "Names", page: null, space: space_id },
        { type: "space", space_id, space_key, op },
      ];
    }
    case "purged": {
      const { space_id, space_key, page_id, tree_rev, viewers } = event;
      return [
        { kind: "Gone", page: page_id, space: space_id, viewers: [...viewers] },
        { type: "tree", space_id, space_key, page_id, op: "deleted", tree_rev },
      ];
    }
  }
}

/** One subscriber as the query sees it: whose stream, and the principal keys it was last resolved with. */
export interface Reader {
  person: string;
  keys: readonly string[];
}

/**
 * One reader's level now on the page and on the space a frame names.
 * `null` means it cannot see it.
 * A space at 0 is seen only through its pages, or holds the named page.
 */
export interface Seen {
  page: number | null;
  space: number | null;
}

export const Seen = {
  default(): Seen {
    return { page: null, space: null };
  },
} as const;

/**
 * Each reader's levels on a frame's page and space (keyed by reader index; absent = sees neither), and that space:
 * `space`, else the page's current one.
 */
export type Levels = [Map<number, Seen>, string | null];

type LevelRow = [number, number | null, number | null, string | null];

interface Probe {
  keyReader: number[];
  keys: string[];
  people: string[];
}

const I32_MAX = 2147483647;

function probe(readers: readonly Reader[]): Probe {
  const p: Probe = { keyReader: [], keys: [], people: [] };
  readers.forEach((reader, i) => {
    const n = Math.min(i, I32_MAX);
    for (const key of reader.keys) {
      p.keyReader.push(n);
      p.keys.push(key);
    }
    p.people.push(reader.person);
  });
  return p;
}

const LEVELS_SQL =
  "WITH who AS (SELECT (w.n - 1)::int4 AS r, w.person FROM unnest($3::uuid[]) WITH ORDINALITY AS " +
  "w(person, n) JOIN omz.people pe ON pe.id = w.person WHERE pe.active), k AS (SELECT k.r, k.key, " +
  "who.person FROM unnest($1::int4[], $2::text[]) AS k(r, key) JOIN who ON who.r = k.r), sp AS (SELECT " +
  "coalesce($5, (SELECT space_id FROM omz.docs_pages WHERE id = $4)) AS id), pl AS (SELECT k.r, " +
  "max(g.level)::int2 AS level, bool_or(p.space_id = (SELECT id FROM sp)) AS here FROM omz.docs_pages " +
  "p JOIN omz.docs_spaces s ON s.id = p.space_id AND s.deleted_at IS NULL JOIN k ON true JOIN " +
  "omz.docs_acl_grants g ON g.principal = k.key AND (g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND " +
  "g.level = 4)) WHERE p.id = $4 AND (s.shared OR s.owner_id = k.person) GROUP BY k.r), sl AS (SELECT " +
  "k.r, coalesce(max(g.level) FILTER (WHERE g.acl_id = s.acl_id), 0)::int2 AS level FROM " +
  "omz.docs_spaces s JOIN k ON true JOIN omz.docs_acl_grants g ON g.principal = k.key WHERE s.id = " +
  "(SELECT id FROM sp) AND (s.shared OR s.owner_id = k.person) AND (g.acl_id = s.acl_id OR EXISTS " +
  "(SELECT 1 FROM omz.docs_pages vp WHERE vp.acl_id = g.acl_id AND vp.space_id = s.id AND " +
  "vp.deleted_at IS NULL)) GROUP BY k.r) SELECT coalesce(pl.r, sl.r), pl.level, coalesce(sl.level, " +
  "CASE WHEN pl.here THEN 0::int2 END), (SELECT id FROM sp) FROM pl FULL JOIN sl ON sl.r = pl.r";

/**
 * Each reader's levels now on the page and the space a frame names, in one round trip; inactive people see nothing.
 * The page: a grant on its access list, or space admin. The space: a grant on it, or a visible page in it.
 */
export async function levels(
  conn: Executor,
  readers: readonly Reader[],
  page: string | null,
  space: string | null,
): Promise<Levels> {
  const p = probe(readers);
  const rows = (await conn
    .unsafe(LEVELS_SQL, [p.keyReader, p.keys, p.people, page, space])
    .values()) as unknown as LevelRow[];
  const at = space !== null ? space : (rows.find((row) => row[3] !== null)?.[3] ?? null);
  const seen = new Map<number, Seen>();
  for (const [r, pageLevel, spaceLevel] of rows) {
    if (r === null || r < 0) continue;
    seen.set(r, { page: pageLevel, space: spaceLevel });
  }
  return [seen, at];
}

const HIDDEN_SQL =
  "WITH k AS (SELECT * FROM unnest($1::int4[], $2::text[]) AS k(r, key) WHERE k.r IN (SELECT (w.n - " +
  "1)::int4 FROM unnest($3::uuid[]) WITH ORDINALITY AS w(person, n) JOIN omz.people pe ON pe.id = " +
  "w.person WHERE pe.active)), t AS (SELECT * FROM unnest($4::int4[], $5::uuid[]) AS t(r, id)) SELECT " +
  "t.r, t.id, (p.id IS NULL) FROM t JOIN omz.docs_spaces s ON s.id = $6 LEFT JOIN omz.docs_pages p ON " +
  "p.id = t.id AND p.space_id = s.id WHERE (p.id IS NOT NULL OR t.id = s.id) AND (NOT " +
  "coalesce(s.shared OR s.owner_id = ($3::uuid[])[t.r + 1], false) OR NOT EXISTS ( SELECT 1 FROM k " +
  "JOIN omz.docs_acl_grants g ON g.principal = k.key WHERE k.r = t.r AND CASE WHEN p.id IS NULL THEN " +
  "g.acl_id = s.acl_id OR EXISTS (SELECT 1 FROM omz.docs_pages vp WHERE vp.acl_id = g.acl_id AND " +
  "vp.space_id = s.id AND vp.deleted_at IS NULL) ELSE s.deleted_at IS NULL AND (g.acl_id = p.acl_id OR " +
  "(g.acl_id = s.acl_id AND g.level = 4)) END))";

/** The told ids (reader, id) in `space`, its pages or the space itself, that their reader cannot see now. */
export async function hidden(
  conn: Executor,
  readers: readonly Reader[],
  told: readonly [number, string][],
  space: string,
): Promise<[number, Item][]> {
  const p = probe(readers);
  const who = told.map(([r]) => r);
  const ids = told.map(([, id]) => id);
  const rows = (await conn
    .unsafe(HIDDEN_SQL, [p.keyReader, p.keys, p.people, who, ids, space])
    .values()) as unknown as [number, string, boolean][];
  const out: [number, Item][] = [];
  for (const [r, id, isSpace] of rows) {
    if (r < 0) continue;
    out.push([r, isSpace ? Item.space(id) : Item.page(id)]);
  }
  return out;
}
