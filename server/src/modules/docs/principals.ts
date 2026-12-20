/**
 * Principal keys are ids: `everyone`, `person:<uuid>` (People), `department:<uuid>` (People's departments),
 * `team:<uuid>` and `group:<uuid>` (identity provider groups) and `role:<name>` (realm roles, API key scopes). No
 * route resolves an address or a name. `GET /api/v1/docs/principals` is the picker.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  compareUtf8,
  decodeCursor,
  encodeCursor,
  type Executor,
  json,
  ListQuery,
  logger,
  OmzError,
  type OmzEnv,
  queryParams,
  serde,
  u32,
  usize,
} from "../../core/index.ts";
import { type KcGroup, Keycloak } from "../identity/index.ts";

// hub.ts before caller.ts: caller.ts and hub.ts import each other, and the hub's graph reads caller.ts values
// at load time, so caller.ts must finish first.
import { hub } from "./hub.ts";
import { Caller, PRINCIPALS_TTL } from "./caller.ts";
import { principalForm, unknownPrincipals } from "./error.ts";
import { parseUuid } from "./http.ts";

const log = logger("omz_docs::principals");

/** The principal every active person holds. */
export const EVERYONE = "everyone";
const KINDS = ["everyone", "person", "department", "team", "group", "role"] as const;
export const DEFAULT_KINDS = ["person", "department", "team", "group"] as const;
const MAX_ROLE = 255;
const TEAMS = "/teams";
const DEPARTMENTS = "/departments";

/** The unit families a principal can name. */
export type UnitKind = "Department" | "Team" | "Group";

const UNIT_KINDS: readonly UnitKind[] = ["Department", "Team", "Group"];

export const UnitKind = {
  Department: "Department" as UnitKind,
  Team: "Team" as UnitKind,
  Group: "Group" as UnitKind,
  ALL: UNIT_KINDS,

  name(kind: UnitKind): string {
    switch (kind) {
      case "Department":
        return "department";
      case "Team":
        return "team";
      case "Group":
        return "group";
    }
  },

  parse(name: string): UnitKind | null {
    return UNIT_KINDS.find((kind) => UnitKind.name(kind) === name) ?? null;
  },

  rank(kind: UnitKind): number {
    switch (kind) {
      case "Department":
        return 2;
      case "Team":
        return 3;
      case "Group":
        return 4;
    }
  },
} as const;

/** `Uuid::parse_str`: the lowercase hyphenated id, or null. */
function uuidOf(text: string): string | null {
  const parsed = parseUuid(text);
  return parsed.ok ? parsed.uuid : null;
}

/** `person:<id>`. */
export function personKey(id: string): string {
  return `person:${id}`;
}

/** The person a `person:<uuid>` key names. */
export function personOf(key: string): string | null {
  if (!key.startsWith("person:")) {
    return null;
  }
  return uuidOf(key.slice("person:".length));
}

/** `department:<id>`, `team:<id>` or `group:<id>`. */
export function unitKey(kind: UnitKind, id: string): string {
  return `${UnitKind.name(kind)}:${id}`;
}

/** The unit a `department:`, `team:` or `group:<uuid>` key names. */
export function unitOf(key: string): [UnitKind, string] | null {
  const at = key.indexOf(":");
  if (at < 0) {
    return null;
  }
  const kind = UnitKind.parse(key.slice(0, at));
  if (kind === null) {
    return null;
  }
  const id = uuidOf(key.slice(at + 1));
  if (id === null) {
    return null;
  }
  return [kind, id];
}

/** `str::to_ascii_lowercase`: only A-Z change. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** `u8::is_ascii_graphic` over every byte: `!` to `~`. */
function asciiGraphic(text: string): boolean {
  return /^[\x21-\x7e]*$/.test(text);
}

/**
 * The stored key for what a client sent, or `null` for a malformed one.
 * `everyone` stays as is. A kind and an id, in any case or form, are written lower-case hyphenated.
 * `role:` and a name of printable ASCII are written lower case.
 */
export function normalize(raw: string): string | null {
  const trimmed = raw.trim();
  if (asciiLower(trimmed) === EVERYONE) {
    return EVERYONE;
  }
  const at = trimmed.indexOf(":");
  if (at < 0) {
    return null;
  }
  const kind = asciiLower(trimmed.slice(0, at));
  const rest = trimmed.slice(at + 1);
  if (kind === "role") {
    const bytes = Buffer.byteLength(rest, "utf8");
    const fits = bytes >= 1 && bytes <= MAX_ROLE && asciiGraphic(rest);
    return fits ? `role:${asciiLower(rest)}` : null;
  }
  const id = uuidOf(rest);
  if (id === null) {
    return null;
  }
  return kind === "person" || UnitKind.parse(kind) !== null ? `${kind}:${id}` : null;
}

/** `key` is already in its stored form. */
export function wellFormed(key: string): boolean {
  return normalize(key) === key;
}

/** Stored keys for what a client sent, or one 422 `docs_principal_form` naming every key in no accepted form. */
export function normalizeKeys(raw: readonly string[]): string[] {
  const keys: string[] = [];
  const bad: string[] = [];
  for (const key of raw) {
    const stored = normalize(key);
    if (stored === null) {
      bad.push(key);
    } else {
      keys.push(stored);
    }
  }
  if (bad.length > 0) {
    throw principalForm(bad);
  }
  return keys;
}

/**
 * Refuses stored `keys` unless each is well formed and names someone.
 * That is an active person, a department People lists, or a team or group the identity provider lists.
 * `everyone` and roles always pass.
 */
export async function validate(conn: Executor, state: AppState, keys: readonly string[]): Promise<void> {
  const bad = keys.filter((key) => !wellFormed(key));
  if (bad.length > 0) {
    throw principalForm(bad);
  }
  const rows = (await conn.unsafe(
    "SELECT k FROM unnest($1::text[]) k \
WHERE (k LIKE 'person:%' AND NOT EXISTS ( \
SELECT 1 FROM omz.people p WHERE p.id = omz.docs_principal_id(k) AND p.active)) \
OR omz.docs_principal_gone(k)",
    [[...keys]],
  )) as unknown as { k: string }[];
  const unknown: string[] = rows.map((row) => row.k);
  const dir = await directory(state);
  unknown.push(...keys.filter((key) => dir.missing(key)));
  if (unknown.length > 0) {
    throw unknownPrincipals(unknown);
  }
}

/** A team or group the identity provider lists. */
export interface Unit {
  kind: UnitKind;
  id: string;
  name: string;
  path: string;
}

/** The teams (groups under `/teams`) and other groups of the identity provider; departments are People's. */
export class Directory {
  constructor(readonly units: Unit[] = []) {}

  static fromGroups(groups: readonly KcGroup[]): Directory {
    const units: Unit[] = [];
    for (const group of groups) {
      let kind: UnitKind;
      if (group.path.startsWith(`${TEAMS}/`)) {
        kind = UnitKind.Team;
      } else if (group.path === TEAMS || group.path === DEPARTMENTS || group.path.startsWith(`${DEPARTMENTS}/`)) {
        continue;
      } else {
        kind = UnitKind.Group;
      }
      units.push({ kind, id: String(group.id).toLowerCase(), name: group.name, path: group.path });
    }
    return new Directory(units);
  }

  /** The team or group with this id. */
  unit(id: string): Unit | null {
    return this.units.find((unit) => unit.id === id) ?? null;
  }

  /** A team or group key naming nothing listed (or a team key naming a group, and the other way round). */
  missing(key: string): boolean {
    const found = unitOf(key);
    if (found === null) {
      return false;
    }
    const [kind, id] = found;
    if (kind === UnitKind.Department) {
      return false;
    }
    const unit = this.unit(id);
    return unit === null || unit.kind !== kind;
  }
}

/**
 * The identity provider's teams and groups, reused for [`PRINCIPALS_TTL`]. Without a configured identity provider
 * there are none; when it cannot be read, there are none until it can (fewer keys never widen access).
 */
export async function directory(state: AppState): Promise<Directory> {
  const h = hub(state);
  const hit = h.directory.fresh(performance.now());
  if (hit !== null) {
    return hit;
  }
  // Callers that miss at once share one listing of the groups.
  return h.directory.once(async () => {
    try {
      return { found: await loadDirectory(state), keep: true };
    } catch (error) {
      log.warn("docs: cannot list identity provider groups; teams and groups confer nothing", {
        error: String(error instanceof Error ? error.message : error),
      });
      return { found: new Directory(), keep: false };
    }
  });
}

async function loadDirectory(state: AppState): Promise<Directory> {
  const url = state.config().keycloak.url;
  if (url === null || url === undefined) {
    return new Directory();
  }
  const groups = await (await Keycloak.new(state)).listGroups();
  return Directory.fromGroups(groups);
}

/**
 * The `team:` and `group:` keys of `person`'s group memberships. Without them (the identity provider cannot be
 * read) the person resolves with fewer keys, never more.
 */
export async function groupKeys(state: AppState, person: string): Promise<string[]> {
  // The directory is read alongside the membership (it never fails: no groups when it cannot be read).
  const listed = directory(state);
  let paths: string[];
  try {
    paths = (await state.membership(person)).groups;
  } catch (error) {
    log.warn("docs: group membership unavailable; no team or group keys", {
      person,
      error: String(error instanceof Error ? error.message : error),
    });
    return [];
  }
  const dir = await listed;
  return dir.units.filter((unit) => paths.includes(unit.path)).map((unit) => unitKey(unit.kind, unit.id));
}

/** The directory snapshot the hub holds. */
export class DirectoryCache {
  private slot: [number, Directory] | null = null;
  private loading: Promise<Directory> | null = null;
  // Bumped by `clear`: a read that started before it caches nothing.
  private generation = 0;

  /**
   * `read()`, or the read already in flight: callers that miss at once share one. What it found is kept when it
   * says so and no `clear` ran meanwhile.
   */
  once(read: () => Promise<{ found: Directory; keep: boolean }>): Promise<Directory> {
    if (this.loading === null) {
      const generation = this.generation;
      const loading = read()
        .then(({ found, keep }) => {
          if (keep && generation === this.generation) {
            this.put(found, performance.now());
          }
          return found;
        })
        .finally(() => {
          if (this.loading === loading) {
            this.loading = null;
          }
        });
      this.loading = loading;
    }
    return this.loading;
  }

  /** The cached directory when it was put less than [`PRINCIPALS_TTL`] before `now` (ms). */
  fresh(now: number): Directory | null {
    const slot = this.slot;
    if (slot === null) {
      return null;
    }
    return Math.max(0, now - slot[0]) < PRINCIPALS_TTL ? slot[1] : null;
  }

  put(found: Directory, now: number): void {
    this.slot = [now, found];
  }

  clear(): void {
    this.generation += 1;
    this.slot = null;
    this.loading = null;
  }
}

/** A person as docs responses show them. */
export interface Person {
  id: string;
  email: string;
  name: string;
  /** Their People photo, when they have one. */
  avatar_url: string | null;
}

/** The active people among `emails` (compared lower case) and `ids`, as [id, email] ordered by id. */
export async function resolve(
  conn: Executor,
  emails: readonly string[],
  ids: readonly string[],
): Promise<[string, string][]> {
  if (emails.length === 0 && ids.length === 0) {
    return [];
  }
  const lower = emails.map((email) => email.trim().toLowerCase());
  const rows = (await conn.unsafe(
    "SELECT id, email FROM omz.people WHERE active AND (lower(email) = ANY($1) OR id = ANY($2)) ORDER BY id",
    [lower, [...ids]],
  )) as unknown as { id: string; email: string }[];
  return rows.map((row) => [row.id, row.email]);
}

/** The ids among `ids` that name active people. */
export async function visibleIds(conn: Executor, ids: readonly string[]): Promise<string[]> {
  return (await resolve(conn, [], ids)).map(([id]) => id);
}

/** `%`, `_` and `\` matched literally in a LIKE pattern. */
export function likeEscape(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export interface PrincipalQuery {
  /** Contains, in a name, an email or a role (prefix matches first); blank lists the first ones. */
  q: string | null;
  /** Comma-separated: person, department, team, group, role (default all but role); everyone matches whenever `q` does. */
  kinds: string | null;
  /** 1 to 200, default 50. */
  limit: number | null;
  /** The `next_cursor` of the previous page. */
  cursor: string | null;
}

export const PrincipalQuery = {
  default(): PrincipalQuery {
    return { q: null, kinds: null, limit: null, cursor: null };
  },
};

/** Something a grant can name. Serializes without `rank`. */
export class Principal {
  constructor(
    /** The key to send in grants. */
    public principal: string,
    public kind: string,
    /** The person's or unit's id (null for everyone and roles). */
    public id: string | null,
    /** The current name. */
    public label: string,
    /** A person's email. */
    public sublabel: string | null,
    public avatar_url: string | null,
    /** Active people it covers, where known: everyone and departments. */
    public member_count: number | null,
    public rank: number,
  ) {}

  toJSON(): Record<string, unknown> {
    return {
      principal: this.principal,
      kind: this.kind,
      id: this.id,
      label: this.label,
      sublabel: this.sublabel,
      avatar_url: this.avatar_url,
      member_count: this.member_count,
    };
  }
}

export interface PrincipalPage {
  items: Principal[];
  next_cursor: string | null;
}

/** `struct PrincipalQuery` as serde_urlencoded reads it (every field an `Option`). */
export const PrincipalQuerySchema = serde(
  z.object({
    q: z.string().nullish(),
    kinds: z.string().nullish(),
    limit: u32().nullish(),
    cursor: z.string().nullish(),
  }),
  { name: "PrincipalQuery" },
);

/** Reads `?q=&kinds=&limit=&cursor=` as axum's `Query<PrincipalQuery>` (one struct: the first bad pair wins). */
export function principalQuery(c: Context<OmzEnv>): PrincipalQuery {
  const raw = queryParams(c, PrincipalQuerySchema);
  return { q: raw.q ?? null, kinds: raw.kinds ?? null, limit: raw.limit ?? null, cursor: raw.cursor ?? null };
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/principals", (c) => principalsList(c, state));
  return app;
}

/** `GET /api/v1/docs/principals` (`docs.principals_list`). */
export async function principalsList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const query = principalQuery(c);
  caller.read();
  return json(c, await list(state, caller, query));
}

interface FoundRow {
  principal: string;
  kind: string;
  id: string | null;
  label: string;
  sublabel: string | null;
  avatar_url: string | null;
  rank: number;
  members: number | null;
}

/** Rust `Ord` of `Option<i64>` reversed: larger counts first, `None` last. */
function reverseOption(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a > b ? -1 : a < b ? 1 : 0;
}

/**
 * The picker: empty departments last, then prefix matches, then kind (everyone, people, departments, teams,
 * groups, roles), head count (most first) and name.
 */
export async function list(state: AppState, caller: Caller, query: PrincipalQuery): Promise<PrincipalPage> {
  const wanted = kinds(query.kinds);
  const needle = (query.q === null ? "" : query.q.trim()).toLowerCase();
  const pattern = likeEscape(needle);
  const rows = (await state.db().sql.unsafe(
    "WITH found AS ( \
SELECT 'everyone' AS principal, 'everyone' AS kind, NULL::uuid AS id, 'Everyone' AS label, \
NULL::text AS sublabel, NULL::text AS avatar_url, 0::int2 AS rank, \
omz.docs_principal_members('everyone') AS members \
UNION ALL \
SELECT 'person:' || p.id, 'person', p.id, omz.docs_display_name(p.name, p.email), p.email, \
omz.docs_person_json(p.id) ->> 'avatar_url', 1::int2, NULL::bigint \
FROM omz.people p WHERE p.active \
UNION ALL \
SELECT 'department:' || d.id, 'department', d.id, d.name, NULL, NULL, 2::int2, \
omz.docs_principal_members('department:' || d.id) \
FROM omz.people_departments d \
UNION ALL \
SELECT DISTINCT g.principal, 'role', NULL::uuid, substr(g.principal, 6), NULL, NULL, 5::int2, NULL::bigint \
FROM omz.docs_acl_grants g WHERE g.principal LIKE 'role:%') \
SELECT principal, kind, id, label, sublabel, avatar_url, rank, members FROM found \
WHERE (kind = ANY($1) OR kind = 'everyone') \
AND ($2 = '' OR label ILIKE '%' || $2 || '%' OR sublabel ILIKE '%' || $2 || '%')",
    [wanted, pattern],
  )) as unknown as FoundRow[];
  const found: Principal[] = rows.map(
    (row) =>
      new Principal(
        row.principal,
        row.kind,
        row.id,
        row.label,
        row.sublabel,
        row.avatar_url,
        row.members,
        row.rank >= 0 && row.rank <= 255 ? row.rank : 255,
      ),
  );
  const matches = (label: string) => needle === "" || label.toLowerCase().includes(needle);
  if (wanted.includes("role")) {
    for (const key of caller.keys()) {
      if (!key.startsWith("role:")) {
        continue;
      }
      const role = key.slice("role:".length);
      if (matches(role)) {
        found.push(rolePrincipal(key, role));
      }
    }
  }
  const dir = await directory(state);
  for (const unit of dir.units) {
    if (wanted.includes(UnitKind.name(unit.kind)) && matches(unit.name)) {
      found.push(unitPrincipal(unit));
    }
  }
  const keyed = found.map((p) => {
    const label = p.label.toLowerCase();
    const prefix =
      needle !== "" &&
      (label.startsWith(needle) || (p.sublabel !== null && p.sublabel.toLowerCase().startsWith(needle)));
    const empty = p.kind === "department" && p.member_count === 0;
    return { p, empty, notPrefix: !prefix, label };
  });
  keyed.sort(
    (a, b) =>
      Number(a.empty) - Number(b.empty) ||
      Number(a.notPrefix) - Number(b.notPrefix) ||
      a.p.rank - b.p.rank ||
      reverseOption(a.p.member_count, b.p.member_count) ||
      compareUtf8(a.label, b.label) ||
      compareUtf8(a.p.principal, b.p.principal),
  );
  const sorted: Principal[] = [];
  for (const { p } of keyed) {
    if (sorted.at(-1)?.principal !== p.principal) {
      sorted.push(p);
    }
  }
  return page(sorted, query);
}

function rolePrincipal(key: string, role: string): Principal {
  return new Principal(key, "role", null, role, null, null, null, 5);
}

function unitPrincipal(unit: Unit): Principal {
  return new Principal(
    unitKey(unit.kind, unit.id),
    UnitKind.name(unit.kind),
    unit.id,
    unit.name,
    null,
    null,
    null,
    UnitKind.rank(unit.kind),
  );
}

export function page(found: Principal[], query: PrincipalQuery): PrincipalPage {
  const paging = new ListQuery({ limit: query.limit ?? undefined, cursor: query.cursor ?? undefined });
  const offset = paging.cursor === undefined ? 0 : decodeCursor(paging.cursor, usize());
  const limit = paging.limit();
  const items = found.slice(offset);
  let next_cursor: string | null = null;
  if (items.length > limit) {
    items.length = limit;
    next_cursor = encodeCursor(offset + limit);
  }
  return { items, next_cursor };
}

export function kinds(raw: string | null): string[] {
  const wanted = (raw ?? "")
    .split(",")
    .map((kind) => kind.trim().toLowerCase())
    .filter((kind) => kind !== "");
  if (wanted.length === 0) {
    return [...DEFAULT_KINDS];
  }
  const bad = wanted.find((kind) => !(KINDS as readonly string[]).includes(kind));
  if (bad !== undefined) {
    throw OmzError.badRequest("docs_unknown_kind", `unknown kind \`${bad}\`: use ${KINDS.join(", ")}`);
  }
  return wanted;
}
