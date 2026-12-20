/**
 * Who the caller is to docs: the [`Level`] scale, the principal keys of the person behind a request,
 * and the [`Caller`] every docs seam takes.
 * Keys are reused for [`PRINCIPALS_TTL`]. Lists filter with `principal = ANY(keys)` in SQL.
 */
import type { Context } from "hono";

import { ADMIN, Actor, type AppState, type OmzEnv, logger, query } from "../../core/index.ts";

import { verifiedRequired } from "./error.ts";
import { hub } from "./hub.ts";
import * as principals from "./principals.ts";
import { EVERYONE, UnitKind } from "./principals.ts";
import { CACHE_SWEEP_AT, DOCS_ADMIN, Origin, PRINCIPALS_TTL, type Principals, READ, WRITE } from "./level.ts";

const log = logger("omz_docs::caller");

// The Level scale, Origin and the constants live in the leaf `level.ts`, so cyclic importers can read them at load.
export {
  CACHE_SWEEP_AT,
  DOCS_ADMIN,
  Level,
  LevelSchema,
  Origin,
  PRINCIPALS_TTL,
  type Principals,
  READ,
  WRITE,
} from "./level.ts";

/** A docs caller: an active person, signed in or through one of their API keys, with their principal keys. */
export class Caller {
  readonly #actor: Actor;
  readonly #principals: Principals;
  readonly #keys: string[];
  readonly #origin: Origin;

  constructor(actor: Actor, found: Principals, keys: string[], origin: Origin) {
    this.#actor = actor;
    this.#principals = found;
    this.#keys = keys;
    this.#origin = origin;
  }

  /**
   * The caller of `actor`, principals reused for up to [`PRINCIPALS_TTL`].
   * Anonymous and setup callers, and people People does not list as active,
   * are refused with 403 `docs_verified_required`.
   */
  static async resolve(state: AppState, actor: Actor, origin: Origin): Promise<Caller> {
    return Caller.resolveWithin(state, actor, origin, PRINCIPALS_TTL);
  }

  /** [`Caller.resolve`] with principals read now: a live socket's periodic re-check never trusts the cache. */
  static async resolveFresh(state: AppState, actor: Actor, origin: Origin): Promise<Caller> {
    return Caller.resolveWithin(state, actor, origin, 0);
  }

  private static async resolveWithin(
    state: AppState,
    actor: Actor,
    origin: Origin,
    maxAge: number,
  ): Promise<Caller> {
    const person = actor.person();
    if (person === undefined) throw verifiedRequired();
    const found = await hub(state).principals.getOrLoad(state, person, maxAge);
    if (found === null) throw verifiedRequired();
    const keys = sortedUnique([...found.keys, ...roleKeys(actor)]);
    return new Caller(actor, found, keys, origin);
  }

  /**
   * `person` reading as themselves, to decide who may be told about a page: no roles, never a super admin.
   * `null` when People does not list them as active.
   */
  static async reader(state: AppState, person: string): Promise<Caller | null> {
    const found = await hub(state).principals.getOrLoad(state, person, PRINCIPALS_TTL);
    if (found === null) return null;
    const actor = Actor.user({ id: person, email: found.email, roles: [] });
    return new Caller(actor, found, [...found.keys], Origin.Direct);
  }

  /**
   * The caller of a request (axum's `FromRequestParts`): the actor the auth layer resolved, anonymous without one,
   * marked as an agent's when it came through MCP.
   */
  static async extract(c: Context<OmzEnv>, state: AppState): Promise<Caller> {
    const actor = (c.get("actor") as Actor | undefined) ?? Actor.anonymous();
    const vars = c.var as unknown as Record<string, unknown>;
    const agent = vars["agentCall"];
    const origin: Origin = agent !== undefined && agent !== null && agent !== false ? Origin.Agent : Origin.Direct;
    return Caller.resolve(state, actor, origin);
  }

  actor(): Actor {
    return this.#actor;
  }

  /** The caller's principal keys, sorted: their person's keys plus `role:` keys from their roles or key scopes. */
  keys(): string[] {
    return this.#keys;
  }

  principals(): Principals {
    return this.#principals;
  }

  personId(): string {
    return this.#principals.person_id;
  }

  /** A server admin signed in as themselves; an API key never is one, whatever its scopes. */
  superAdmin(): boolean {
    if (this.#actor.data.kind !== "user") return false;
    return this.#actor.can(ADMIN);
  }

  /** Holds `docs:admin` (or `admin`): docs-wide settings, health and imports. Personal spaces stay out of reach. */
  docsAdmin(): boolean {
    return this.#actor.can(DOCS_ADMIN);
  }

  /** The request came from an agent through MCP. */
  viaAgent(): boolean {
    return this.#origin === Origin.Agent;
  }

  /** The API key the request came with, if any. */
  apiKeyId(): string | null {
    const data = this.#actor.data;
    if (data.kind !== "api_key") return null;
    return data.key_id;
  }

  /** How the request reached docs. */
  origin(): Origin {
    return this.#origin;
  }

  /** The coarse gate of every docs read, before the access lists decide. */
  read(): this {
    this.#actor.require(READ);
    return this;
  }

  /** The coarse gate of every docs write, before the access lists decide. */
  write(): this {
    this.#actor.require(WRITE);
    return this;
  }
}

/**
 * Forgets every cached principal set and the group directory, so the next request reads People, group
 * membership and the identity provider's groups again.
 */
export function forgetPrincipals(state: AppState): void {
  const h = hub(state);
  h.principals.clear();
  h.directory.clear();
}

/** Realm roles of a signed-in person, scopes of an API key: today's v0.1 group keys, so role grants keep working. */
export function roleKeys(actor: Actor): string[] {
  const data = actor.data;
  const granted: string[] = data.kind === "user" ? data.roles : data.kind === "api_key" ? data.scopes : [];
  const out: string[] = [];
  for (const role of granted) {
    const key = principals.normalize(`role:${role}`);
    if (key !== null && key !== undefined) out.push(key);
  }
  return out;
}

/** A hit this close to the end of its [`PRINCIPALS_TTL`] is served and loaded again meanwhile (ms). */
export const REFRESH_AHEAD = 5_000;

/** How a person's principals are read (the database and the identity provider; tests count them). */
export type PrincipalsLoader = (state: AppState, person: string) => Promise<Principals | null>;

// One load of a person's principals in flight: when it started and its answer.
interface Flight {
  at: number;
  answer: Promise<Principals | null>;
}

/**
 * Principals per person, reused for [`PRINCIPALS_TTL`]. Callers that miss at once share one load. A hit near
 * the end of its life starts the next load, so a steady reader never waits for one. Nothing older than the TTL
 * is served.
 */
export class PrincipalCache {
  readonly map = new Map<string, [number, Principals]>();
  private readonly flights = new Map<string, Flight>();
  // Bumped by `clear`: a load that started before it serves its own callers and caches nothing.
  private generation = 0;

  constructor(private readonly loader: PrincipalsLoader = load) {}

  async getOrLoad(state: AppState, person: string, maxAge: number): Promise<Principals | null> {
    const now = performance.now();
    const entry = this.lock().get(person);
    const hit = this.fresh(person, maxAge, now);
    if (hit !== null) {
      const at = (entry as [number, Principals])[0];
      if (maxAge >= PRINCIPALS_TTL && since(now, at) >= PRINCIPALS_TTL - REFRESH_AHEAD && !this.flights.has(person)) {
        this.start(state, person).catch((error: unknown) => {
          log.debug("refreshing principals ahead failed; the next miss loads them", { person, error: String(error) });
        });
      }
      return hit;
    }
    // A load in flight serves this call when it started within `maxAge` (a fresh read starts its own).
    const flight = this.flights.get(person);
    if (flight !== undefined && since(now, flight.at) < maxAge) {
      return flight.answer;
    }
    return this.start(state, person);
  }

  // Loads `person`'s principals now and caches them, unless `clear` ran meanwhile.
  private start(state: AppState, person: string): Promise<Principals | null> {
    const generation = this.generation;
    const flight: Flight = { at: performance.now(), answer: Promise.resolve(null) };
    flight.answer = (async () => {
      try {
        const loaded = await this.loader(state, person);
        if (generation === this.generation) {
          if (loaded === null) {
            this.lock().delete(person);
          } else {
            this.put(person, loaded, flight.at);
          }
        }
        return loaded;
      } finally {
        if (this.flights.get(person) === flight) {
          this.flights.delete(person);
        }
      }
    })();
    this.flights.set(person, flight);
    return flight.answer;
  }

  /** Expired entries are dropped once the map is big, so people who stopped calling do not pile up. */
  put(person: string, found: Principals, now: number): void {
    const map = this.lock();
    if (map.size >= CACHE_SWEEP_AT) {
      for (const [id, [at]] of map) {
        if (!(since(now, at) < PRINCIPALS_TTL)) map.delete(id);
      }
    }
    map.set(person, [now, found]);
  }

  fresh(person: string, maxAge: number, now: number): Principals | null {
    const entry = this.lock().get(person);
    if (entry === undefined) return null;
    const [at, found] = entry;
    return since(now, at) < maxAge ? found : null;
  }

  clear(): void {
    this.generation += 1;
    this.flights.clear();
    this.lock().clear();
  }

  /** The map itself (a std `Mutex` guard in Rust; JS runs one task at a time). */
  lock(): Map<string, [number, Principals]> {
    return this.map;
  }
}

// `Instant::saturating_duration_since`, in ms.
function since(now: number, at: number): number {
  return Math.max(0, now - at);
}

function sortedUnique(keys: string[]): string[] {
  const sorted = keys.toSorted(byBytes);
  const out: string[] = [];
  for (const key of sorted) {
    if (out[out.length - 1] !== key) out.push(key);
  }
  return out;
}

// Rust `String` order: by UTF-8 bytes.
function byBytes(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

interface PersonRow {
  email: string;
  name: string;
  department_id: string | null;
}

// Ids only, so a reused address or name never reaches a grant made for someone else. An inactive person, or one
// People does not list, has no principals at all.
async function load(state: AppState, person: string): Promise<Principals | null> {
  const sql = state.db().sql;
  const rows = (await query(() =>
    sql.unsafe("SELECT email, name, department_id FROM omz.people WHERE id = $1 AND active", [person]),
  )) as unknown as PersonRow[];
  const row = rows[0];
  if (row === undefined) return null;
  const keys = [EVERYONE, principals.personKey(person)];
  if (row.department_id !== null) keys.push(principals.unitKey(UnitKind.Department, row.department_id));
  keys.push(...(await principals.groupKeys(state, person)));
  return {
    person_id: person,
    email: row.email,
    name: row.name,
    keys: sortedUnique(keys),
  };
}
