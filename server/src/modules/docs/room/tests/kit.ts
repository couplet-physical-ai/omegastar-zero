// A migrated database with one live page, a test authenticator and the docs routes behind it.
// The room PostgreSQL tests and the editor's live harness share it, so it loads outside the test runner.

import { Hono } from "hono";

import {
  Actor,
  AppState,
  Config,
  Db,
  MIGRATOR,
  type Membership,
  type Migrator,
  type ModuleSpec,
  type OmzEnv,
  OmzError,
  type Sql,
  newId,
  onError,
  runMigrations,
  uuidSimple,
} from "../../../../core/index.ts";
import { TempDb } from "../../../../core/testing.ts";
import { spec as identitySpec } from "../../../identity/index.ts";
import { spec as notifySpec } from "../../../notify/index.ts";
import { spec as peopleSpec } from "../../../people/index.ts";
import { Level } from "../../caller.ts";
import * as grants from "../../db/grants.ts";
import { spec as docsSpec } from "../../index.ts";
import { personKey } from "../../principals.ts";

export const ADA = "018f0000-0000-7000-8000-000000000a0a";
export const BOB = "018f0000-0000-7000-8000-000000000b0b";
export const DOMAIN = "docs.example.org";

const TOKENS = new Map<string, Actor>();

export function user(id: string): Actor {
  return Actor.user({ id, email: `${id}@example.org`, roles: ["docs:read", "docs:write"] });
}

/** A session token for `actor` that the test authenticator accepts until it is revoked. */
export function issue(actor: Actor): string {
  const token = `omz_s_${uuidSimple(newId())}`;
  TOKENS.set(token, actor);
  return token;
}

/** Forgets the session `token`; a bearer with it is then refused. */
export function revoke(token: string): void {
  TOKENS.delete(token);
}

async function testAuth(_state: AppState, headers: Headers): Promise<Actor> {
  const auth = headers.get("authorization");
  const bearer = auth?.startsWith("Bearer ") === true ? auth.slice("Bearer ".length) : null;
  const rawCookie = headers.get("cookie");
  const cookie = rawCookie?.startsWith("omz_session=") === true ? rawCookie.slice("omz_session=".length) : null;
  if (bearer !== null) {
    const actor = TOKENS.get(bearer);
    if (actor === undefined) throw OmzError.unauthorized();
    return actor;
  }
  if (cookie !== null) return TOKENS.get(cookie) ?? Actor.anonymous();
  return Actor.anonymous();
}

async function membership(_state: AppState, _person: string): Promise<Membership> {
  return { email: "", groups: [] };
}

/** The docs routes behind the test authenticator (axum's `authenticate` layer). */
export function authenticated(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  });
  app.route("/", docsSpec().routes(state));
  return app;
}

function modules(): ModuleSpec[] {
  // Notify's tables take the mention and watch notices a derive sends.
  return [identitySpec(), peopleSpec(), notifySpec(), docsSpec()];
}

export class Kit {
  private constructor(
    private readonly temp: TempDb,
    readonly url: string,
    readonly db: Db,
    readonly pool: Sql,
    readonly acl: string,
    readonly page: string,
  ) {}

  // The pools of the states made by [`state`].
  private readonly dbs: Db[] = [];

  static async create(): Promise<Kit | null> {
    const temp = await TempDb.create();
    if (temp === null) {
      return null;
    }
    const url = temp.url;
    const db = await temp.connect();
    try {
      const migrators: Migrator[] = [MIGRATOR];
      for (const m of modules()) if (m.migrations !== null) migrators.push(m.migrations);
      await runMigrations(db.sql, migrators);
      const pool = db.sql;
      await pool.unsafe(
        "INSERT INTO omz.people (id, email, name) VALUES ($1, 'ada@example.org', 'Ada'), ($2, 'bob@example.org', 'Bob')",
        [ADA, BOB],
      );
      const acl = await grants.newAcl(
        pool,
        [
          [personKey(ADA), Level.Edit],
          [personKey(BOB), Level.Edit],
        ],
        null,
      );
      const space = (
        (await pool.unsafe(
          "INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('LIVE', 'live', 'team', $1) RETURNING id",
          [acl],
        )) as unknown as { id: string }[]
      )[0]!.id;
      const page = (
        (await pool.unsafe(
          "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) VALUES ($1, 'a', $2, 'Live') RETURNING id",
          [space, acl],
        )) as unknown as { id: string }[]
      )[0]!.id;
      return new Kit(temp, url, db, pool, acl, page);
    } catch (error) {
      await db.sql.end({ timeout: 1 }).catch(() => {});
      await temp.drop();
      throw error;
    }
  }

  async state(): Promise<AppState> {
    const config = Config.default();
    config.domain = DOMAIN;
    const state = new AppState(config, modules(), testAuth);
    const db = await Db.connect(this.url);
    await state.attachDb(db);
    state.setMembership(membership);
    this.dbs.push(db);
    return state;
  }

  async close(): Promise<void> {
    // Each state's pool closes as a server's does: the work it still runs (stores, derives) ends first.
    for (const db of this.dbs.splice(0)) {
      await db.close(1).catch(() => {});
    }
    await this.pool.end({ timeout: 1 }).catch(() => {});
    await this.temp.drop();
  }
}

/** Runs `body` on a fresh kit, dropped afterwards; does nothing when no server is configured. */
export async function withKit(body: (kit: Kit) => Promise<void>): Promise<void> {
  const kit = await Kit.create();
  if (kit === null) return;
  try {
    await body(kit);
  } finally {
    await kit.close();
  }
}

export async function count(pool: Sql, sql: string, args: unknown[]): Promise<number> {
  const rows = (await pool.unsafe(sql, args as never[])) as unknown as { count: unknown }[];
  return Number(rows[0]!.count);
}
