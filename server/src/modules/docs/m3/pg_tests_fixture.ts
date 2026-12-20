// The shared fixture of the m3 PostgreSQL tests (Rust `m3/pg_tests.rs`): a migrated database with four people
// and the ENG space holding the page "Plan". Other test files import it as Rust did with `crate::m3::pg_tests::…`.
import postgres from "postgres";

import {
  Actor,
  AppState,
  Config,
  type Membership,
  type ModuleSpec,
  OmzError,
  setupAuthenticator,
  uuidFromU128,
} from "../../../core/index.ts";
import { TempDb } from "../../../core/testing.ts";
import { spec as identitySpec } from "../../identity/index.ts";
import { spec as notifySpec } from "../../notify/index.ts";
import { spec as peopleSpec } from "../../people/index.ts";
import { Caller, Level, Origin } from "../caller.ts";
import { newAcl } from "../db/grants.ts";
import { spec } from "../index.ts";
import { personKey } from "../principals.ts";
import { CommentKind, type NewComment } from "./comments/index.ts";
import { SENT } from "./notify/index.ts";

/** Admin of the space. */
export const ADA = uuidFromU128(0xa1n);
/** May comment. */
export const BOB = uuidFromU128(0xb2n);
/** No access. */
export const CAROL = uuidFromU128(0xc3n);
/** Inactive. */
export const GONE = uuidFromU128(0xe5n);
export const RW = ["docs:read", "docs:write"] as const;

// oxlint-disable-next-line typescript/no-explicit-any
export type Any = any;

export class Fixture {
  private constructor(
    private readonly temp: TempDb,
    readonly state: AppState,
    readonly page: string,
  ) {}

  /** A fresh database with the people and the page, or `null` when `OMZ_TEST_DATABASE_URL` is unset. */
  static async create(): Promise<Fixture | null> {
    const temp = await TempDb.create();
    if (temp === null) return null;
    const modules: ModuleSpec[] = [identitySpec(), peopleSpec(), notifySpec(), spec()];
    const state = AppState.new(Config.default(), modules, setupAuthenticator);
    await state.attachDb(await temp.connect());
    state.setMembership(membership);
    const pool = state.db().pool();
    await pool.unsafe(
      "INSERT INTO omz.people (id, email, name, active) " +
        "SELECT id, lower(name) || '@example.org', name, active " +
        "FROM unnest($1::uuid[], $2::text[], $3::bool[]) AS t(id, name, active)",
      [
        pool.array([ADA, BOB, CAROL, GONE]) as never,
        pool.array(["Ada", "Bob", "Carol", "Gone"]) as never,
        pool.array([true, true, true, false]) as never,
      ],
    );
    const spaceAcl = await newAcl(
      pool,
      [
        [personKey(ADA), Level.Admin],
        [personKey(BOB), Level.Comment],
      ],
      null,
    );
    const rows = (await pool.unsafe(
      "WITH s AS (INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('ENG', 'Eng', 'team', $1) " +
        "RETURNING id) " +
        "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) SELECT s.id, 'a', $1, 'Plan' FROM s " +
        "RETURNING id",
      [spaceAcl],
    )) as unknown as { id: string }[];
    return new Fixture(temp, state, rows[0]!.id);
  }

  async caller(id: string): Promise<Caller> {
    return Caller.resolve(this.state, user(id), Origin.Direct);
  }

  /** The inbox items of `person` of `kind`, oldest first: (title, data). */
  async inbox(person: string, kind: string): Promise<[string, Any][]> {
    const rows = (await this.pool().unsafe(
      "SELECT title, data FROM omz.notify_inbox WHERE person_id = $1 AND kind = $2 ORDER BY created_at, id",
      [person, kind],
    )) as unknown as { title: string; data: unknown }[];
    return rows.map((row) => [row.title, row.data]);
  }

  async bodies(person: string): Promise<string[]> {
    const rows = (await this.pool().unsafe(
      "SELECT body FROM omz.notify_inbox WHERE person_id = $1 ORDER BY created_at, id",
      [person],
    )) as unknown as { body: string }[];
    return rows.map((row) => row.body);
  }

  async audits(action: string): Promise<number> {
    const rows = (await this.pool().unsafe("SELECT count(*) FROM omz.audit_log WHERE action = $1", [
      action,
    ])) as unknown as { count: number | string }[];
    return Number(rows[0]!.count);
  }

  async inboxTotal(person: string): Promise<number> {
    const rows = (await this.pool().unsafe("SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1", [
      person,
    ])) as unknown as { count: number | string }[];
    return Number(rows[0]!.count);
  }

  async sentAudits(): Promise<unknown[]> {
    const rows = (await this.pool().unsafe("SELECT data FROM omz.audit_log WHERE action = $1 ORDER BY id", [
      SENT,
    ])) as unknown as { data: unknown }[];
    return rows.map((row) => row.data);
  }

  private pool(): postgres.Sql {
    return this.state.db().pool() as unknown as postgres.Sql;
  }

  /** Closes the pool and drops the database. */
  async close(): Promise<void> {
    await this.state.db().close(0);
    await this.temp.drop();
  }
}

export function user(id: string): Actor {
  return Actor.user({ id, email: "", roles: [...RW] });
}

export function membership(_state: AppState, _person: string): Promise<Membership> {
  return Promise.resolve({ email: "", groups: [] });
}

export function pageComment(body: string): NewComment {
  return { id: null, kind: CommentKind.Page, body, parent_id: null, anchor: null };
}

/** The error `result` fails with (Rust `result.unwrap_err()`); an `Ok` throws. */
export async function failure(result: Promise<unknown>): Promise<OmzError> {
  let value: unknown;
  try {
    value = await result;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error(`called unwrap_err on Ok: ${JSON.stringify(value)}`);
}

/** The code of the error `result` fails with (Rust `result.unwrap_err().body().error.code`). */
export async function code(result: Promise<unknown>): Promise<string> {
  return (await failure(result)).body().error.code;
}
