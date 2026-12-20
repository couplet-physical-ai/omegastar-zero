/**
 * `docs.me_get`: who you are to docs (the principal keys your access is checked against), your personal space
 * (made on your first call), your counts and the limits this server enforces. The docs shell's first call.
 */
import { type Context, Hono } from "hono";

import { type AppState, json, logger, OmzError, type OmzEnv } from "../../core/index.ts";
import { schemaVersion } from "../../lib/docmodel/index.ts";

import { Caller } from "./caller.ts";
import { type Limits, limits } from "./limits.ts";
import * as personal from "./personal.ts";
import * as stars from "./stars.ts";

const log = logger("omz_docs::me");

/** You, as People lists you. */
export interface MePerson {
  id: string;
  email: string;
  name: string;
}

/** A space named in a reference. */
export interface SpaceRef {
  id: string;
  key: string;
  name: string;
  icon: string | null;
}

/** What your lists hold. */
export interface Counts {
  /** Pages and spaces you starred and can still view. */
  starred: number;
}

/** What `docs.me_get` answers. */
export interface Me {
  person: MePerson;
  /** Exactly the keys your access is checked against. */
  principals: string[];
  super_admin: boolean;
  /** Null only when it could not be made just now (the next call tries again). */
  personal_space: SpaceRef | null;
  default_space_key: string | null;
  counts: Counts;
  /** The document schema version writes are validated against. */
  schema_version: number;
  limits: Limits;
}

/** `GET /api/v1/docs/me` (`docs.me_get`). */
export async function meGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  caller.read();
  return json(c, await me(state, caller));
}

/** The answer of `docs.me_get`. */
export async function me(state: AppState, c: Caller): Promise<Me> {
  const p = c.principals();
  let personalSpace: SpaceRef | null;
  try {
    const [, s] = await personal.ensure(state, c);
    personalSpace = { id: s.id, key: s.key, name: s.name, icon: s.icon };
  } catch (error) {
    log.warn("docs: could not make the caller's personal space", { error: OmzError.from(error).message });
    personalSpace = null;
  }
  const superAdmin = c.superAdmin();
  const defaultSpaceKey = personalSpace === null ? null : personalSpace.key;
  const starred = await stars.visibleCount(state, c);
  return {
    person: { id: p.person_id, email: p.email, name: p.name },
    principals: [...p.keys],
    super_admin: superAdmin,
    personal_space: personalSpace,
    default_space_key: defaultSpaceKey,
    counts: { starred },
    schema_version: schemaVersion(),
    limits: limits(),
  };
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/me", (c) => meGet(c, state));
  return app;
}
