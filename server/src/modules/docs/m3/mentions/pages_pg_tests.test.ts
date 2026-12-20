/**
 * Pages in `mentions.search` follow docs' read rule: docs answers the search ([`searchPages`]).
 * The search runs through the mentions route on the schema the identity, people and docs migrations build.
 */

import { describe, expect, test } from "bun:test";
import type { Hono } from "hono";

import { Actor, type AppState, type OmzEnv, type Sql, newId } from "../../../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../../../core/testing.ts";
import { spec as identitySpec } from "../../../identity/index.ts";
import { spec as mentionsSpec } from "../../../mentions/index.ts";
import { spec as peopleSpec } from "../../../people/index.ts";
import { spec as docsSpec } from "../../index.ts";
import { register } from "./pages.ts";

/** The migrations of four modules run; bun's 5 s default is too short for that. */
const SLOW = 120_000; // ms

type Json = unknown;

class Fixture {
  private actor: Actor = Actor.anonymous();
  private readonly router: Hono<OmzEnv>;
  private readonly docs: Hono<OmzEnv>;

  private constructor(
    readonly state: AppState,
    private readonly temp: TempDb,
  ) {
    this.router = moduleApp(state, [mentionsSpec()]);
    this.docs = moduleApp(state, [docsSpec()]);
  }

  /** Mentions, identity, people and docs (enabled) on a fresh database, docs answering page searches. */
  static async create(): Promise<Fixture | null> {
    const temp = await TempDb.create();
    if (temp === null) return null;
    const specs = [mentionsSpec(), identitySpec(), peopleSpec(), { ...docsSpec(), defaultEnabled: true }];
    let fixture: Fixture | null = null;
    const state = testState(specs, {
      authenticator: () => Promise.resolve(fixture?.actor ?? Actor.anonymous()),
    });
    await state.attachDb(await temp.connect());
    register(state);
    fixture = new Fixture(state, temp);
    return fixture;
  }

  get pool(): Sql {
    return this.state.db().sql;
  }

  async person(name: string): Promise<string> {
    const id = newId();
    await this.pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [
      id,
      `${name.toLowerCase()}@example.com`,
      name,
    ]);
    return id;
  }

  async acl(grants: [string, number][]): Promise<string> {
    const [row] = await this.pool.unsafe<{ id: string }[]>("INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id");
    const acl = (row as { id: string }).id;
    for (const [principal, level] of grants) {
      await this.pool.unsafe("INSERT INTO omz.docs_acl_grants (acl_id, principal, level) VALUES ($1, $2, $3)", [
        acl,
        principal,
        level,
      ]);
    }
    return acl;
  }

  /** A team space (or a personal one when `key` starts with `~`) with its access list; returns [space, acl]. */
  async space(
    key: string,
    name: string,
    grants: [string, number][],
    owner: string | null = null,
  ): Promise<[string, string]> {
    const acl = await this.acl(grants);
    const id = newId();
    await this.pool.unsafe(
      "INSERT INTO omz.docs_spaces (id, key, name, kind, acl_id, owner_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, key, name, key.startsWith("~") ? "personal" : "team", acl, owner],
    );
    return [id, acl];
  }

  /** A page on `acl` (its space's, or a list of its own when restricted), `age` minutes old. */
  async page(space: string, acl: string, title: string, age: number, own = false): Promise<string> {
    const id = newId();
    await this.pool.unsafe(
      "INSERT INTO omz.docs_pages (id, space_id, position, title, acl_id, own_acl, updated_at) " +
        "VALUES ($1, $2, 'a', $3, $4, $5, now() - make_interval(mins => $6))",
      [id, space, title, acl, own, age],
    );
    return id;
  }

  async sql(statement: string, id: string): Promise<void> {
    await this.pool.unsafe(statement, [id]);
  }

  async call(actor: Actor, query: string): Promise<[number, Json]> {
    this.actor = actor;
    const response = await this.router.request(`/api/v1/mentions/search?${query}`);
    return [response.status, (await response.json()) as Json];
  }

  /** The status docs answers when `actor` opens page `id`. */
  async open(actor: Actor, id: string): Promise<number> {
    this.actor = actor;
    return (await this.docs.request(`/api/v1/docs/pages/${id}`)).status;
  }

  async labels(actor: Actor, query: string): Promise<string[]> {
    const [status, page] = await this.call(actor, query);
    expect(status, `${query}: ${JSON.stringify(page)}`).toBe(200);
    return (page as { items: { label: string }[] }).items.map((item) => item.label);
  }

  async drop(): Promise<void> {
    await this.state.db().close();
    await this.temp.drop();
  }
}

function user(id: string, roles: string[]): Actor {
  return Actor.user({ id, email: "someone@example.com", roles });
}

async function withFixture(body: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await Fixture.create();
  if (fx === null) return;
  try {
    await body(fx);
  } finally {
    await fx.drop();
  }
}

const VIEW = 1;
const ADMIN_LEVEL = 4;

describe("mentions pages follow docs access", () => {
  test(
    "a_page_is_found_exactly_when_docs_lets_the_caller_read_it",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.person("Ada");
        const mara = await fx.person("Mara");
        const [team, teamAcl] = await fx.space("TEAM", "Team", [
          ["everyone", VIEW],
          [`person:${ada}`, ADMIN_LEVEL],
        ]);
        const [board, boardAcl] = await fx.space("BOARD", "Board", [[`person:${ada}`, ADMIN_LEVEL]]);
        const [ops, opsAcl] = await fx.space("OPS", "Ops", [
          ["role:ops", VIEW],
          [`person:${ada}`, ADMIN_LEVEL],
        ]);
        await fx.page(team, teamAcl, "Plan [v2]", 5);
        await fx.page(team, teamAcl, "Old plan", 1);
        const gone = await fx.page(team, teamAcl, "Plan gone", 0);
        await fx.sql("UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1", gone);
        // Restricted to Ada alone: Mara views the space but not this page.
        const hush = await fx.acl([[`person:${ada}`, ADMIN_LEVEL]]);
        await fx.page(team, hush, "Plan hush", 2, true);
        await fx.page(board, boardAcl, "Plan secret", 0);
        await fx.page(ops, opsAcl, "Plan ops", 9);
        // A page of the board shared with Mara on its own list.
        const lent = await fx.acl([
          [`person:${ada}`, ADMIN_LEVEL],
          [`person:${mara}`, VIEW],
        ]);
        await fx.page(board, lent, "Plan lent", 7, true);
        const [mine, mineAcl] = await fx.space("~ada", "Ada's space", [[`person:${ada}`, ADMIN_LEVEL]], ada);
        await fx.page(mine, mineAcl, "Plan mine", 3);
        const docs = "kinds=doc&q=plan";

        expect(await fx.labels(user(mara, ["docs:read"]), docs)).toEqual(["Plan [v2]", "Plan lent", "Old plan"]);
        expect(await fx.labels(user(mara, ["docs:read", "OPS"]), docs)).toEqual([
          "Plan [v2]",
          "Plan lent",
          "Plan ops",
          "Old plan",
        ]);
        // Space admin of every team space, and the owner of the personal one.
        expect(await fx.labels(user(ada, ["docs:read"]), docs)).toEqual([
          "Plan secret",
          "Plan hush",
          "Plan mine",
          "Plan [v2]",
          "Plan lent",
          "Plan ops",
          "Old plan",
        ]);
        // docs refuses every read without docs:read; a deleted space hides its pages.
        expect(await fx.labels(user(mara, ["docs:write"]), docs)).toEqual([]);
        await fx.sql("UPDATE omz.docs_spaces SET deleted_at = now() WHERE id = $1", ops);
        expect(await fx.labels(user(mara, ["docs:read", "ops"]), docs)).toEqual([
          "Plan [v2]",
          "Plan lent",
          "Old plan",
        ]);
        const [, page] = await fx.call(user(mara, ["docs:read"]), "kinds=doc&q=v2");
        const item = (page as { items: Record<string, string>[] }).items[0] as Record<string, string>;
        const id = item["id"] as string;
        expect(item).toEqual({
          kind: "doc",
          id,
          label: "Plan [v2]",
          detail: "Team",
          url: `/docs/pages/${id}`,
          markup: `@[Plan [v2\\]](doc:${id})`,
        });
      }),
    SLOW,
  );

  test(
    "search_finds_exactly_the_pages_opening_them_allows",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.person("Ada");
        const mara = await fx.person("Mara");
        const [team, teamAcl] = await fx.space("TEAM", "Team", [
          ["everyone", VIEW],
          [`person:${ada}`, ADMIN_LEVEL],
        ]);
        const [board, boardAcl] = await fx.space("BOARD", "Board", [[`person:${ada}`, ADMIN_LEVEL]]);
        const [mine, mineAcl] = await fx.space("~ada", "Ada's space", [[`person:${ada}`, ADMIN_LEVEL]], ada);
        const hush = await fx.acl([[`person:${ada}`, ADMIN_LEVEL]]);
        const lent = await fx.acl([
          [`person:${ada}`, ADMIN_LEVEL],
          [`person:${mara}`, VIEW],
        ]);
        const pages: Record<string, string> = {
          "Plan open": await fx.page(team, teamAcl, "Plan open", 0),
          // Restricted to Ada inside a space Mara reads.
          "Plan hush": await fx.page(team, hush, "Plan hush", 1, true),
          // A space only Ada administers.
          "Plan admin only": await fx.page(board, boardAcl, "Plan admin only", 2),
          // Shared with Mara on its own list in that space.
          "Plan lent": await fx.page(board, lent, "Plan lent", 3, true),
          "Plan mine": await fx.page(mine, mineAcl, "Plan mine", 4),
        };
        for (const actor of [user(mara, ["docs:read"]), user(ada, ["docs:read"])]) {
          const found = new Set(await fx.labels(actor, "kinds=doc&q=plan"));
          const opens: string[] = [];
          for (const [title, id] of Object.entries(pages)) {
            if ((await fx.open(actor, id)) === 200) opens.push(title);
          }
          expect([...found].toSorted()).toEqual(opens.toSorted());
        }
        // The member never sees the admin-only or restricted page.
        expect(await fx.labels(user(mara, ["docs:read"]), "kinds=doc&q=plan")).toEqual(["Plan open", "Plan lent"]);
      }),
    SLOW,
  );

  test(
    "a_server_admin_finds_pages_no_grant_reaches_but_not_in_personal_spaces",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.person("Ada");
        const root = await fx.person("Root");
        const [board, boardAcl] = await fx.space("BOARD", "Board", [[`person:${ada}`, ADMIN_LEVEL]]);
        await fx.page(board, boardAcl, "Plan secret", 0);
        const [mine, mineAcl] = await fx.space("~ada", "Ada's space", [[`person:${ada}`, ADMIN_LEVEL]], ada);
        await fx.page(mine, mineAcl, "Plan mine", 3);
        const docs = "kinds=doc&q=plan";
        expect(await fx.labels(user(root, ["admin"]), docs)).toEqual(["Plan secret"]);
        // docs:admin is docs-wide settings, not a read of every page (docs `Caller.superAdmin`).
        expect(await fx.labels(user(root, ["docs:read", "docs:admin"]), docs)).toEqual([]);
        // An API key is never a server admin, whatever its scopes.
        const key = Actor.apiKey({ key_id: newId(), owner: root, scopes: ["admin"] });
        expect(await fx.labels(key, docs)).toEqual([]);
        // A person People lists as inactive reads nothing in docs.
        await fx.sql("UPDATE omz.people SET active = false WHERE id = $1", ada);
        expect(await fx.labels(user(ada, ["docs:read"]), docs)).toEqual([]);
      }),
    SLOW,
  );

  test(
    "search_reaching_pages_answers_200_on_the_migrated_schema",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.person("Ada");
        const [team, teamAcl] = await fx.space("TEAM", "Team", [["everyone", VIEW]]);
        await fx.page(team, teamAcl, "Ada notes", 0);
        const [status, page] = await fx.call(user(ada, ["people:read", "docs:read"]), "q=ada");
        expect(status, JSON.stringify(page)).toBe(200);
        expect((page as { items: { label: string }[] }).items.map((item) => item.label)).toEqual(["Ada", "Ada notes"]);
      }),
    SLOW,
  );
  test(
    "pages_come_from_spaces_the_caller_may_read",
    () =>
      withFixture(async (fx) => {
        const ada = await fx.person("Ada");
        const mara = await fx.person("Mara");
        const [open, openAcl] = await fx.space("TEAM", "Team", [
          ["everyone", VIEW],
          [`person:${ada}`, ADMIN_LEVEL],
        ]);
        const [closed, closedAcl] = await fx.space("BOARD", "Board", [[`person:${ada}`, ADMIN_LEVEL]]);
        const [shared, sharedAcl] = await fx.space("OPS", "Ops", [
          [`person:${ada}`, ADMIN_LEVEL],
          ["role:ops", VIEW],
        ]);
        await fx.page(open, openAcl, "Plan [v2]", 5);
        await fx.page(open, openAcl, "Old plan", 1);
        const gone = await fx.page(open, openAcl, "Plan gone", 0);
        await fx.sql("UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1", gone);
        await fx.page(closed, closedAcl, "Plan secret", 0);
        await fx.page(shared, sharedAcl, "Plan ops", 9);
        const reader = (roles: string[]): Actor => user(mara, roles);
        const docs = "kinds=doc&q=plan";
        expect(await fx.labels(reader(["docs:read"]), docs)).toEqual(["Plan [v2]", "Old plan"]);
        expect(await fx.labels(reader(["docs:read", "ops"]), docs)).toEqual(["Plan [v2]", "Plan ops", "Old plan"]);
        // Docs reads nothing without docs:read; docs:admin is docs-wide settings, not every page.
        expect(await fx.labels(reader(["docs:write", "ops"]), docs)).toEqual([]);
        expect(await fx.labels(reader(["docs:read", "docs:admin"]), docs)).toEqual(["Plan [v2]", "Old plan"]);
        expect(await fx.labels(user(ada, ["docs:read"]), docs)).toEqual([
          "Plan secret",
          "Plan [v2]",
          "Plan ops",
          "Old plan",
        ]);
        expect(await fx.labels(reader(["admin"]), docs)).toEqual(["Plan secret", "Plan [v2]", "Plan ops", "Old plan"]);
        await fx.pool.unsafe("INSERT INTO omz.docs_acl_grants (acl_id, principal, level) VALUES ($1, $2, $3)", [
          closedAcl,
          `person:${mara}`,
          VIEW,
        ]);
        expect(await fx.labels(reader(["docs:read"]), docs)).toEqual(["Plan secret", "Plan [v2]", "Old plan"]);
      }),
    SLOW,
  );
});
