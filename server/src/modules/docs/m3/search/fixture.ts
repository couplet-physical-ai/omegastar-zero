/** Test databases for the knowledge features: a migrated state, people, spaces with grants and pages with text. */
import { Hono } from "hono";
import postgres from "postgres";

import {
  Actor,
  AppState,
  type Authenticator,
  Config,
  type Membership,
  type ModuleSpec,
  type OmzEnv,
  onError,
  setupAuthenticator,
  type Sql,
  uuidFromU128,
} from "../../../../core/index.ts";

import { TempDb } from "../../../../core/testing.ts";
import { spec as identitySpec } from "../../../identity/index.ts";
import { spec as notifySpec } from "../../../notify/index.ts";
import { spec as peopleSpec } from "../../../people/index.ts";
import { Caller, Origin } from "../../caller.ts";
import { spec } from "../../index.ts";

export const ANA = uuidFromU128(0xa1n);
export const BO = uuidFromU128(0xb2n);
export const CHEN = uuidFromU128(0xc3n);
/** Inactive. */
export const GONE = uuidFromU128(0xe5n);
export const RW: readonly string[] = ["docs:read", "docs:write"];

const UUID_OID = 2950;

const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * An optional test database template comes from `OMZ_TEST_DB_TEMPLATE`.
 * Use a database with `CREATE EXTENSION vector` installed when the test role cannot create it.
 * When unset, PostgreSQL uses its default template.
 */
export function templateFromEnv(): string | null {
  const name = process.env["OMZ_TEST_DB_TEMPLATE"];
  if (name === undefined || name === "") return null;
  if (!PLAIN_NAME.test(name)) throw new Error(`OMZ_TEST_DB_TEMPLATE is not a plain database name: ${name}`);
  return name;
}

/** A response body as tests read it (Rust `serde_json::Value`). */
// oxlint-disable-next-line typescript/no-explicit-any
export type Json = any;

export class TestDb {
  private constructor(
    private readonly temp: TempDb,
    readonly state: AppState,
  ) {}

  /** A fresh migrated database with Ana, Bo, Chen and an inactive person; `null` without a test server. */
  static create(): Promise<TestDb | null> {
    return TestDb.createWith(Config.default(), "");
  }

  /** As [`TestDb.create`], running `before` (SQL) ahead of the migrations. */
  static createWith(config: Config, before: string): Promise<TestDb | null> {
    return TestDb.createAuthed(config, before, setupAuthenticator);
  }

  /**
   * As [`TestDb.createWith`], checking credentials with `auth`. `template` (default: `OMZ_TEST_DB_TEMPLATE`, else
   * none) is the database the new one is copied from; `null` forces PostgreSQL's default. The database is core's
   * [`TempDb`], dropped by [`TestDb.close`] (or here, when the setup fails).
   */
  static async createAuthed(
    config: Config,
    before: string,
    auth: Authenticator,
    template: string | null = templateFromEnv(),
  ): Promise<TestDb | null> {
    const temp = await TempDb.create({ template });
    if (temp === null) {
      return null;
    }
    let state: AppState | null = null;
    try {
      if (before !== "") {
        const pool = postgres(temp.url, { max: 1, onnotice: () => {}, connect_timeout: 10 });
        try {
          await pool.unsafe(before);
        } finally {
          await pool.end({ timeout: 5 });
        }
      }
      state = AppState.new(config, modules(), auth);
      await state.attachDb(await temp.connect());
      state.setMembership(membership);
      await state.db().sql.unsafe(
        "INSERT INTO omz.people (id, email, name, active) " +
          "SELECT id, lower(name) || '@example.org', name, active " +
          "FROM unnest($1::uuid[], $2::text[], $3::bool[]) AS t(id, name, active)",
        [
          [ANA, BO, CHEN, GONE],
          ["Ana", "Bo", "Chen", "Gone"],
          [true, true, true, false],
        ],
      );
      return new TestDb(temp, state);
    } catch (error) {
      await state?.db().close(0).catch(() => {});
      await temp.drop();
      throw error;
    }
  }

  pool(): Sql {
    return this.state.db().sql;
  }

  async close(): Promise<void> {
    try {
      await this.state.db().close(0);
    } finally {
      await this.temp.drop();
    }
  }

  /** A team space keyed `key` with these grants (principal, level 1 to 4). */
  async space(key: string, grants: [string, number][]): Promise<Space> {
    const acl = await this.acl(grants);
    const rows = (await this.pool().unsafe(
      "INSERT INTO omz.docs_spaces (key, name, acl_id) VALUES ($1, $1 || ' space', $2) RETURNING id",
      [key, acl],
    )) as unknown as { id: string }[];
    return { id: (rows[0] as { id: string }).id, acl };
  }

  /** A new access list holding `grants`. */
  async acl(grants: [string, number][]): Promise<string> {
    const rows = (await this.pool().unsafe(
      "INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id",
    )) as unknown as { id: string }[];
    const acl = (rows[0] as { id: string }).id;
    for (const [principal, level] of grants) {
      await this.pool().unsafe("INSERT INTO omz.docs_acl_grants (acl_id, principal, level) VALUES ($1, $2, $3)", [
        acl,
        principal,
        level,
      ]);
    }
    return acl;
  }

  /** A page in `space` (its list) with `title` and body `text`, created by Ana. */
  page(space: Space, title: string, text: string): Promise<string> {
    return this.pageIn(space, space.acl, null, [title, text]);
  }

  /** A page under `parent`, governed by `acl`. */
  async pageIn(space: Space, acl: string, parent: string | null, [title, text]: [string, string]): Promise<string> {
    const sql = this.pool();
    const uuid = (value: string | null) => sql.typed(value as never, UUID_OID);
    const rows = (await sql.unsafe(
      "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, content_text, acl_id, own_acl, " +
        "created_by, owner_id) " +
        "VALUES ($1, $2, 'a' || (SELECT count(*) FROM omz.docs_pages), $3, $4, $5, $5 <> $6, $7, $7) " +
        "RETURNING id",
      [uuid(space.id), uuid(parent), title, text, uuid(acl), uuid(space.acl), uuid(ANA)] as never[],
    )) as unknown as { id: string }[];
    return (rows[0] as { id: string }).id;
  }

  async exec(sql: string): Promise<void> {
    await this.pool().unsafe(sql);
  }

  caller(id: string, roles: readonly string[]): Promise<Caller> {
    return Caller.resolveFresh(this.state, user(id, roles), Origin.Direct);
  }

  /** The module's router. */
  router(): Hono<OmzEnv> {
    return spec().routes(this.state);
  }

  /** `request` as `actor`, the whole response. */
  async respond(actor: Actor, request: Request): Promise<Response> {
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/", this.router());
    return app.request(request);
  }

  /** `request` as `actor`: the status and the JSON body (null when empty or not JSON). */
  async call(actor: Actor, request: Request): Promise<[number, Json]> {
    const response = await this.respond(actor, request);
    const text = await response.text();
    let body: Json = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return [response.status, body];
  }

  /** `GET path` as `actor`. */
  get(actor: Actor, path: string): Promise<[number, Json]> {
    return this.call(actor, new Request(`http://localhost${path}`));
  }
}

/** A space's id and its access list. */
export interface Space {
  id: string;
  acl: string;
}

function modules(): ModuleSpec[] {
  return [identitySpec(), peopleSpec(), notifySpec(), spec()];
}

function membership(_state: AppState, _person: string): Promise<Membership> {
  return Promise.resolve({ email: "", groups: [] });
}

export function user(id: string, roles: readonly string[]): Actor {
  return Actor.user({ id, email: "", roles: [...roles] });
}

export function person(id: string): string {
  return `person:${id}`;
}
