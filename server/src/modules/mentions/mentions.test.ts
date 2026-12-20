// The same cases use the same names.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Hono } from "hono";

import {
  Actor,
  type AppState,
  OmzError,
  type OmzEnv,
  type OpenApi,
  type Sql,
  VERSION,
  newId,
  setState,
} from "../../core/index.ts";
import { TempDb, moduleApp, spec as stub, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { spec as notifySpec } from "../notify/index.ts";
import * as hooks from "./hooks.ts";
import type { HookHit, HookQuery, SearchHook } from "./hooks.ts";
import { spec } from "./index.ts";
import * as pages from "./pages.ts";
import type { PageQuery, PageSearch } from "./pages.ts";

function operationIds(doc: OpenApi): string[] {
  const paths = (doc as { paths?: Record<string, Record<string, { operationId?: string }>> }).paths ?? {};
  return Object.values(paths)
    .flatMap((path) => [path["get"], path["post"]])
    .filter((operation) => operation !== undefined)
    .flatMap((operation) => (operation.operationId === undefined ? [] : [operation.operationId]));
}

const TABLES = `
CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL, title text,
  active boolean NOT NULL DEFAULT true);
`;

/** Whether `text` matches the SQL `ILIKE` pattern `pattern`, with `\\` escaping `%`, `_` and itself. */
function ilike(pattern: string, text: string): boolean {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (char === "\\") {
      index += 1;
      source += (pattern[index] ?? "").replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
    } else if (char === "%") {
      source += ".*";
    } else if (char === "_") {
      source += ".";
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "is").test(text);
}

interface ShelvedPage {
  id: string;
  title: string;
  space: string;
  /** Minutes since the page changed. */
  age: number;
}

/**
 * A page search as docs registers one, over pages kept in memory: every page is readable.
 * Its order, `LIMIT` and `OFFSET` follow the `PageSearch` contract. It keeps who asked it what.
 */
class Shelf {
  readonly shelved: ShelvedPage[] = [];
  asked: [string | undefined, PageQuery][] = [];

  readonly search: PageSearch = (_state, actor, query) => {
    this.asked.push([actor.person(), { ...query, words: [...query.words] }]);
    const first = (page: ShelvedPage): number => (ilike(query.prefix, page.title.toLowerCase()) ? 0 : 1);
    const start = Number(query.offset);
    return Promise.resolve(
      this.shelved
        .filter((page) => query.words.every((word) => ilike(word, page.title)))
        .toSorted((a, b) => first(a) - first(b) || a.age - b.age || a.id.localeCompare(b.id))
        .slice(start, start + query.take)
        .map((page) => ({ id: page.id, label: page.title, detail: page.space })),
    );
  };

  /** Takes what the search was asked since the last call. */
  taken(): [string | undefined, PageQuery][] {
    const taken = this.asked;
    this.asked = [];
    return taken;
  }
}

type Json = unknown;
type InboxRow = [string, string, string, string, string, string | null, Json];

class Fixture {
  /** Who the next request comes from; the Rust test put the actor in the request's extensions. */
  private actor: Actor = Actor.anonymous();
  private readonly router: Hono<OmzEnv>;

  /** The page search this fixture registered. */
  readonly shelf = new Shelf();
  /** Puts back the page search registered before this fixture's own, when it registered one. */
  private unregister: () => void = () => {};

  /** Takes this fixture's own page search out of the server's page searches. */
  unregisterShelf(): void {
    this.unregister();
  }

  private constructor(
    readonly state: AppState,
    private readonly temp: TempDb,
  ) {
    this.router = moduleApp(state, [spec()]);
  }

  static create(docs: boolean): Promise<Fixture | null> {
    return Fixture.with(docs, null);
  }

  /**
   * With the module `notes` too, enabled or not, when given.
   * Registers its shelf as the page search unless `register` is false.
   */
  static async with(docs: boolean, notes: boolean | null, register = true): Promise<Fixture | null> {
    const temp = await TempDb.create();
    if (temp === null) return null;
    const specs = [spec(), notifySpec(), stub("people", true), stub("docs", docs)];
    if (notes !== null) specs.push(stub("notes", notes));
    let fixture: Fixture | null = null;
    const state = testState(specs, {
      authenticator: () => Promise.resolve(fixture?.actor ?? Actor.anonymous()),
    });
    await state.attachDb(await temp.connect());
    await state.db().sql.unsafe(TABLES).simple();
    fixture = new Fixture(state, temp);
    if (register) fixture.unregister = pages.register(state, fixture.shelf.search);
    return fixture;
  }

  get pool(): Sql {
    return this.state.db().sql;
  }

  async person(name: string, email: string): Promise<string> {
    const id = newId();
    await this.pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, email, name]);
    return id;
  }

  /** A page titled `title` in the space named `space`, `age` minutes old, on the shelf. */
  page(space: string, title: string, age: number): string {
    const id = newId();
    this.shelf.shelved.push({ id, title, space, age });
    return id;
  }

  async sql(statement: string, id: string): Promise<void> {
    await this.pool.unsafe(statement, [id]);
  }

  call(actor: Actor, method: string, uri: string, body: Json | null = null): Promise<[number, Json]> {
    return this.raw(actor, method, uri, body === null ? null : JSON.stringify(body));
  }

  /** Like `call`, with the body text as given. */
  async raw(
    actor: Actor,
    method: string,
    uri: string,
    body: string | null,
    contentType: string | null = "application/json",
  ): Promise<[number, Json]> {
    this.actor = actor;
    const response = await this.router.request(uri, {
      method,
      headers: contentType === null ? {} : { "content-type": contentType },
      ...(body === null ? {} : { body }),
    });
    const text = await response.text();
    let value: Json = null;
    try {
      value = JSON.parse(text);
    } catch {
      value = null;
    }
    return [response.status, value];
  }

  /** The labels found for `query`, and the next cursor. */
  async labels(actor: Actor, query: string): Promise<[string[], string | null]> {
    const [status, page] = await this.call(actor, "GET", `/api/v1/mentions/search?${query}`);
    expect(status, `${query}: ${JSON.stringify(page)}`).toBe(200);
    const { items, next_cursor } = page as { items: { label: string }[]; next_cursor: string | null };
    return [items.map((item) => item.label), next_cursor];
  }

  async inbox(): Promise<InboxRow[]> {
    const rows = await this.pool.unsafe<
      { person_id: string; kind: string; title: string; body: string; url: string; actor_id: string | null; data: Json }[]
    >("SELECT person_id, kind, title, body, url, actor_id, data FROM omz.notify_inbox ORDER BY id");
    return rows.map((row) => [row.person_id, row.kind, row.title, row.body, row.url, row.actor_id, row.data]);
  }

  async drop(): Promise<void> {
    this.unregister();
    await this.state.db().close();
    await this.temp.drop();
  }
}

function user(id: string, roles: string[]): Actor {
  return Actor.user({ id, email: "someone@example.com", roles });
}

/** Runs `body` on a fresh fixture with docs on, and drops its database even when `body` fails. */
async function withFixture(body: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await Fixture.create(true);
  if (fx === null) return;
  try {
    await body(fx);
  } finally {
    await fx.drop();
  }
}

/** The status and the error message of an answer. */
function refusal([status, body]: [number, Json]): [number, string | undefined] {
  return [status, (body as { error?: { message?: string } } | null)?.error?.message];
}

/** The status, the error code and the sorted `error.fields` keys of an answer: what a refusal's contract is.
 * Its message follows the parsing library (serde, now its TypeScript stand-in), so it is not compared. */
function outcome([status, body]: [number, Json]): [number, string | undefined, string[]] {
  const error = (body as { error?: { code?: string; fields?: Record<string, string> } } | null)?.error;
  return [status, error?.code, Object.keys(error?.fields ?? {}).toSorted()];
}

/** A cursor made of `json`, as the server encodes one. */
function cursorOf(json: string): string {
  return Buffer.from(json).toString("base64url");
}

/** The kind `note` of a module `notes`, which finds its notes by a word in the title.
 * It keeps who asked it what, and fails on `q=broken`. */
class Notes implements SearchHook {
  asked: [string | undefined, HookQuery][] = [];

  kind(): string {
    return "note";
  }

  module(): string {
    return "notes";
  }

  permission(): string {
    return "notes:read";
  }

  readableBy(actor: Actor): boolean {
    return actor.can("notes:read") || actor.can("notes:write");
  }

  search(_state: AppState, actor: Actor, query: HookQuery): Promise<HookHit[]> {
    this.asked.push([actor.person(), { ...query }]);
    if (query.q === "broken") {
      return Promise.reject(OmzError.unauthorized());
    }
    const words = query.q.split(" ").map((word) => word.toLowerCase());
    return Promise.resolve(
      NOTE_TITLES.map((title, index) => [index, title] as const)
        .filter(([, title]) => words.every((word) => title.toLowerCase().includes(word)))
        .slice(query.offset)
        .map(([index, title]) => ({ id: `n${index}`, label: title, detail: `note ${index}`, url: `/notes/n${index}` })),
    );
  }
}

const NOTES = new Notes();

const NOTE_TITLES = ["Ann one", "Ann two", "Ann three"];

/** A second hook of the kind `note`, which finds nothing. */
const NO_NOTES: SearchHook = {
  kind: () => "note",
  module: () => "notes",
  permission: () => "notes:read",
  readableBy: () => true,
  search: () => Promise.resolve([]),
};

/** Takes what `NOTES` was asked since the last call. */
function asked(): [string | undefined, HookQuery][] {
  const taken = NOTES.asked;
  NOTES.asked = [];
  return taken;
}

/** The kind comes after people and pages, in the hook's order, and asks as the caller. */
async function hookHitsComeLast(fx: Fixture, ada: string, all: Actor): Promise<void> {
  asked();
  expect(await fx.labels(all, "q=%20ann%20%20")).toEqual([
    ["Ann A", "Ann notes", "Ann one", "Ann two", "Ann three"],
    null,
  ]);
  const query: HookQuery = { q: "ann", offset: 0, take: 21 };
  expect(asked()).toEqual([[ada, query]]);
  const [status, page] = await fx.call(all, "GET", "/api/v1/mentions/search?q=two&kinds=note");
  expect(status).toBe(200);
  expect(page).toEqual({
    items: [
      { kind: "note", id: "n1", label: "Ann two", detail: "note 1", url: "/notes/n1", markup: "@[Ann two](note:n1)" },
    ],
    next_cursor: null,
  });
}

/** Its hits page on with the cursor; the hook gets the offset. */
async function hookHitsPageOn(fx: Fixture, all: Actor): Promise<void> {
  asked();
  const [first, cursor] = await fx.labels(all, "q=ann&limit=3");
  expect(first).toEqual(["Ann A", "Ann notes", "Ann one"]);
  expect(await fx.labels(all, `q=ann&limit=3&cursor=${cursor}`)).toEqual([["Ann two", "Ann three"], null]);
  const offsets = asked().map(([, query]) => [query.offset, query.take]);
  expect(offsets).toEqual([
    [0, 4],
    [1, 4],
  ]);
}

/** Without the permission the kind is left out, and asking for it is refused. */
async function hookRefusals(fx: Fixture, ada: string): Promise<void> {
  asked();
  const reader = user(ada, ["people:read"]);
  expect((await fx.labels(reader, "q=ann"))[0]).toEqual(["Ann A"]);
  expect(asked()).toEqual([]);
  const [status] = await fx.call(reader, "GET", "/api/v1/mentions/search?kinds=note");
  expect(status).toBe(403);
  const notesOnly = user(ada, ["notes:read"]);
  expect((await fx.labels(notesOnly, "q=one"))[0]).toEqual(["Ann one"]);
  const writer = user(ada, ["notes:write"]);
  expect((await fx.labels(writer, "q=two&kinds=note"))[0]).toEqual(["Ann two"]);
  expect(asked().length).toBe(2);
}

/** A hook that fails leaves its kind out; the rest still comes back. An unknown kind names the known ones. */
async function hookFailures(fx: Fixture, all: Actor): Promise<void> {
  asked();
  expect(await fx.labels(all, "q=broken")).toEqual([[], null]);
  expect(asked().length).toBe(1);
  const [status, unknown] = await fx.call(all, "GET", "/api/v1/mentions/search?kinds=memo");
  expect(status).toBe(400);
  expect((unknown as { error: { message: string } }).error.message).toBe(
    "unknown kind `memo`; kinds are person, doc, note",
  );
}

/**
 * A cursor offset past 2^53 stays exact in the next cursor (Rust `usize`); the hook gets it as a number (see
 * `HookQuery.offset`), here the nearest double.
 */
async function hookOffsetsPast2To53(fx: Fixture, all: Actor): Promise<void> {
  const seen: HookQuery[] = [];
  const many: SearchHook = {
    kind: () => "note",
    module: () => "notes",
    permission: () => "notes:read",
    readableBy: () => true,
    search: (_state, _actor, query) => {
      seen.push({ ...query });
      return Promise.resolve(
        ["a", "b", "c", "d", "e"].map((id) => ({ id, label: `Ann ${id}`, detail: "", url: `/notes/${id}` })),
      );
    },
  };
  hooks.register(many);
  try {
    const cursor = cursorOf('{"kind":2,"offset":9007199254740993}');
    const [labels, next] = await fx.labels(all, `q=ann&limit=3&cursor=${cursor}`);
    expect(labels).toEqual(["Ann a", "Ann b", "Ann c"]);
    expect(Buffer.from(next ?? "", "base64url").toString()).toBe('{"kind":2,"offset":9007199254740996}');
    expect(seen).toEqual([{ q: "ann", offset: 9007199254740992, take: 4 }]);
  } finally {
    hooks.register(NOTES);
  }
}

/** The module turned off, or not installed, adds nothing and is not asked. */
async function hookModulesOff(): Promise<void> {
  for (const notes of [false, null]) {
    const fx = await Fixture.with(true, notes);
    if (fx === null) return;
    try {
      const ada = await fx.person("Ann A", "a@example.com");
      expect(await fx.labels(user(ada, ["people:read", "notes:read"]), "q=ann")).toEqual([["Ann A"], null]);
      expect(asked()).toEqual([]);
    } finally {
      await fx.drop();
    }
  }
}

/** A page search whose query names a column that does not exist, the database error v0.2.5's page query hit. */
const missingColumn: PageSearch = async (state) => {
  await state.db().sql.unsafe("SELECT s.visibility FROM omz.people s");
  return [];
};

/** A page search whose database query fails. */
const brokenPages: PageSearch = () => Promise.reject(OmzError.db(new Error("the second page search broke")));

describe("mentions", () => {
  test("without_a_page_search_there_are_no_pages_and_people_still_come", async () => {
    const fx = await Fixture.with(true, null, false);
    if (fx === null) return;
    try {
      const ada = await fx.person("Ada", "ada@example.com");
      fx.page("Team", "Ada notes", 0);
      const both = user(ada, ["people:read", "docs:read"]);
      expect(await fx.labels(both, "q=ada")).toEqual([["Ada"], null]);
      const [status, page] = await fx.call(both, "GET", "/api/v1/mentions/search?q=ada&kinds=doc");
      expect([status, page]).toEqual([200, { items: [], next_cursor: null }]);
      expect(fx.shelf.taken()).toEqual([]);
      expect(pages.registered(fx.state)).toEqual([]);
    } finally {
      await fx.drop();
    }
  });

  test("operations_keep_their_ids_for_agents", () => {
    const ids = operationIds(spec().openapi()).toSorted();
    expect(ids).toEqual(["mentions.notify", "mentions.search"]);
  });

  test("openapi_matches_the_golden_document", async () => {
    const doc = spec().openapi();
    expect(doc.info.version).toBe(VERSION);
    doc.info.version = "<version>";
    const golden: unknown = await Bun.file(new URL("../../../../tests/parity/golden/openapi-mentions.json", import.meta.url)).json();
    expect(JSON.parse(JSON.stringify(doc))).toEqual(golden);
  });

  test("people_come_best_match_first_and_only_when_every_word_matches", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const mara = await fx.person("Mara Ada", "mara@example.com");
    await fx.person("Ada Zed", "zed@example.com");
    await fx.person("Bea", "ada.b@example.com");
    await fx.person("Axb Ann", "axb@example.com");
    const gone = await fx.person("Ada Gone", "gone@example.com");
    await fx.sql("UPDATE omz.people SET active = false WHERE id = $1", gone);
    await fx.sql("UPDATE omz.people SET title = 'Data lead' WHERE id = $1", mara);
    const reader = user(mara, ["people:read"]);
    expect(await fx.labels(reader, "q=ADA")).toEqual([["Ada Zed", "Bea", "Mara Ada"], null]);
    expect(await fx.labels(reader, "q=ada%20%20mar")).toEqual([["Mara Ada"], null]);
    expect(await fx.labels(reader, "q=lead")).toEqual([["Mara Ada"], null]);
    expect(await fx.labels(reader, "q=a_b")).toEqual([[], null]);
    expect(await fx.labels(reader, "q=a%25b")).toEqual([[], null]);
    const [status, page] = await fx.call(reader, "GET", "/api/v1/mentions/search?q=zed");
    expect(status).toBe(200);
    const item = (page as { items: Record<string, string>[] }).items[0] as Record<string, string>;
    const id = item["id"] as string;
    expect(item).toEqual({
      kind: "person",
      id,
      label: "Ada Zed",
      detail: "zed@example.com",
      url: `/people/${id}`,
      markup: `@[Ada Zed](person:${id})`,
    });
    expect(Object.keys(item)).toEqual(["kind", "id", "label", "detail", "url", "markup"]);
    await fx.drop();
  });

  test("pages_come_from_the_registered_page_search_after_people", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    await fx.sql("UPDATE omz.people SET title = 'Plan [v2] lead' WHERE id = $1", ada);
    const plan = fx.page("Team", "Plan [v2]", 5);
    fx.page("Team", "Old plan", 1);
    const both = user(ada, ["people:read", "docs:read"]);
    const [status, page] = await fx.call(both, "GET", "/api/v1/mentions/search?q=%20PLAN%20%20[v2]");
    expect(status).toBe(200);
    expect(page).toEqual({
      items: [
        {
          kind: "person",
          id: ada,
          label: "Ada",
          detail: "ada@example.com",
          url: `/people/${ada}`,
          markup: `@[Ada](person:${ada})`,
        },
        {
          kind: "doc",
          id: plan,
          label: "Plan [v2]",
          detail: "Team",
          url: `/docs/pages/${plan}`,
          markup: `@[Plan [v2\\]](doc:${plan})`,
        },
      ],
      next_cursor: null,
    });
    // The words as ILIKE patterns and the whole query as a prefix, lower case and escaped as for people.
    const words = ["%plan%", "%[v2]%"];
    expect(fx.shelf.taken()).toEqual([[ada, { words, prefix: "plan [v2]%", take: 21, offset: 0n }]]);
    expect(await fx.labels(both, "q=a_b%25c%5Cd%20x&kinds=doc")).toEqual([[], null]);
    expect(fx.shelf.taken()).toEqual([
      [ada, { words: ["%a\\_b\\%c\\\\d%", "%x%"], prefix: "a\\_b\\%c\\\\d x%", take: 21, offset: 0n }],
    ]);
    // A cursor into pages hands its offset over exactly, also past 2^53, with `limit + 1` to take.
    const cursor = cursorOf('{"kind":1,"offset":9007199254740993}');
    expect(await fx.labels(both, `q=plan%20[v2]&limit=2&cursor=${cursor}`)).toEqual([[], null]);
    expect(fx.shelf.taken()).toEqual([[ada, { words, prefix: "plan [v2]%", take: 3, offset: 9007199254740993n }]]);
    await fx.drop();
  });

  test("a_caller_without_docs_read_never_reaches_the_page_search", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    fx.page("Team", "Ada notes", 0);
    const reader = user(ada, ["people:read"]);
    expect(await fx.labels(reader, "q=ada")).toEqual([["Ada"], null]);
    const [status] = await fx.call(reader, "GET", "/api/v1/mentions/search?q=ada&kinds=doc");
    expect(status).toBe(403);
    const [anonymous] = await fx.call(Actor.anonymous(), "GET", "/api/v1/mentions/search?q=ada&kinds=doc");
    expect(anonymous).toBe(401);
    expect(fx.shelf.taken()).toEqual([]);
    // Docs' own permissions let the caller search pages; which pages, the page search decides.
    expect((await fx.labels(user(ada, ["docs:read"]), "q=ada"))[0]).toEqual(["Ada notes"]);
    expect(fx.shelf.taken().length).toBe(1);
    await fx.drop();
  });

  test("a_failing_page_search_fails_the_search_as_v025s_page_query_did", async () => {
    const fx = await Fixture.with(true, null, false);
    if (fx === null) return;
    try {
      const ada = await fx.person("Ada", "ada@example.com");
      const both = user(ada, ["people:read", "docs:read"]);
      // v0.2.5 read pages with its own query; a database error there failed the whole search with its error body.
      const remove = pages.register(fx.state, missingColumn);
      for (const query of ["q=ada", "q=ada&kinds=doc", "q=ada&kinds=doc,person"]) {
        const [status, body] = await fx.call(both, "GET", `/api/v1/mentions/search?${query}`);
        expect([query, status, (body as { error: { code: string; message: string } }).error]).toEqual([
          query,
          500,
          expect.objectContaining({ code: "database_error", message: "database error" }),
        ]);
      }
      // People alone never ask the page search.
      expect(await fx.labels(both, "q=ada&kinds=person")).toEqual([["Ada"], null]);
      // A search that throws before it answers a promise also fails the whole search with its error.
      remove();
      pages.register(fx.state, () => {
        throw OmzError.db(new Error("the page search broke at once"));
      });
      const [status, body] = await fx.call(both, "GET", "/api/v1/mentions/search?q=ada&kinds=doc");
      expect([status, (body as { error: { code: string } }).error.code]).toEqual([500, "database_error"]);
    } finally {
      await fx.drop();
    }
  });

  test("with_several_page_searches_a_failing_one_is_left_out_unless_all_fail", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    try {
      const ada = await fx.person("Ann A", "a@example.com");
      fx.page("Team", "Ann notes", 0);
      const reader = user(ada, ["docs:read"]);
      const second = pages.register(fx.state, brokenPages);
      // Docs' pages still come; the failure is logged.
      expect(await fx.labels(reader, "q=ann&kinds=doc")).toEqual([["Ann notes"], null]);
      // Every search failing answers the first failure, as one failing search does.
      second();
      const removeShelf = pages.registered(fx.state)[0];
      expect(removeShelf).toBe(fx.shelf.search);
      fx.unregisterShelf();
      pages.register(fx.state, brokenPages);
      pages.register(fx.state, () => Promise.reject(new Error("the third page search broke")));
      const [status, body] = await fx.call(reader, "GET", "/api/v1/mentions/search?q=ann&kinds=doc");
      expect([status, (body as { error: { code: string } }).error.code]).toEqual([500, "database_error"]);
    } finally {
      await fx.drop();
    }
  });

  test("several_page_searches_answer_one_after_another_and_page_on_with_the_cursor", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    try {
      const ada = await fx.person("Ann A", "a@example.com");
      fx.page("Team", "Ann notes", 0);
      fx.page("Team", "Ann plan", 1);
      const other = new Shelf();
      other.shelved.push({ id: newId(), title: "Ann wiki", space: "Wiki", age: 0 });
      other.shelved.push({ id: newId(), title: "Ann wiki two", space: "Wiki", age: 1 });
      other.shelved.push({ id: newId(), title: "Bob wiki", space: "Wiki", age: 2 });
      const reader = user(ada, ["docs:read"]);
      // The first search alone answers as before.
      expect(await fx.labels(reader, "q=ann&kinds=doc")).toEqual([["Ann notes", "Ann plan"], null]);
      const remove = pages.register(fx.state, other.search);
      // Its pages first, in its order, then the next search's, in its order.
      expect((await fx.labels(reader, "q=ann&kinds=doc"))[0]).toEqual(["Ann notes", "Ann plan", "Ann wiki", "Ann wiki two"]);
      // Pages of one, two and five: the cursor carries across both searches.
      const seen: string[][] = [];
      let cursor: string | null = null;
      for (const limit of [1, 2, 5]) {
        const after: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
        const [labels, next] = await fx.labels(reader, `q=ann&kinds=doc&limit=${limit}${after}`);
        seen.push(labels);
        cursor = next;
      }
      expect([seen, cursor]).toEqual([[["Ann notes"], ["Ann plan", "Ann wiki"], ["Ann wiki two"]], null]);
      // A page that starts past all of the first search's pages starts in the second at the right place.
      const [status, page] = await fx.call(reader, "GET", "/api/v1/mentions/search?q=ann&kinds=doc&limit=1&cursor=" +
        encodeURIComponent(Buffer.from(JSON.stringify({ kind: 0, offset: 3 })).toString("base64url")));
      expect([status, (page as { items: { label: string }[] }).items.map((hit) => hit.label)]).toEqual([200, ["Ann wiki two"]]);
      remove();
      expect(pages.registered(fx.state)).toEqual([fx.shelf.search]);
    } finally {
      await fx.drop();
    }
  });

  test("pages_continue_across_kinds_with_the_cursor", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ann A", "a@example.com");
    await fx.person("Ann B", "b@example.com");
    await fx.person("Ann C", "c@example.com");
    fx.page("Team", "Ann notes", 0);
    fx.page("Team", "Ann plan", 1);
    const both = user(ada, ["people:read", "docs:read"]);
    const [first, cursor1] = await fx.labels(both, "q=ann&limit=2");
    expect(first).toEqual(["Ann A", "Ann B"]);
    expect(cursor1).not.toBeNull();
    const [second, cursor2] = await fx.labels(both, `q=ann&limit=2&cursor=${cursor1}`);
    expect(second).toEqual(["Ann C", "Ann notes"]);
    expect(cursor2).not.toBeNull();
    expect(await fx.labels(both, `q=ann&limit=2&cursor=${cursor2}`)).toEqual([["Ann plan"], null]);
    expect(await fx.labels(both, "q=ann&limit=3&kinds=person")).toEqual([["Ann A", "Ann B", "Ann C"], null]);
    const [peopleFirst, cursor3] = await fx.labels(both, "q=ann&limit=4&kinds=doc,person,doc");
    expect(peopleFirst).toEqual(["Ann notes", "Ann plan", "Ann A", "Ann B"]);
    expect(cursor3).not.toBeNull();
    expect(await fx.labels(both, `q=ann&limit=4&kinds=doc,person,doc&cursor=${cursor3}`)).toEqual([["Ann C"], null]);
    const [status] = await fx.call(both, "GET", "/api/v1/mentions/search?cursor=nonsense");
    expect(status).toBe(400);
    await fx.drop();
  });

  test("kinds_follow_what_the_caller_may_read", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    fx.page("Team", "Ada notes", 0);
    expect((await fx.labels(user(ada, ["people:read", "docs:read"]), "q=ada"))[0]).toEqual(["Ada", "Ada notes"]);
    expect((await fx.labels(user(ada, ["people:read"]), "q=ada"))[0]).toEqual(["Ada"]);
    expect((await fx.labels(user(ada, ["docs:read"]), "q=ada"))[0]).toEqual(["Ada notes"]);
    expect((await fx.labels(user(ada, ["admin"]), "q=ada&kinds=person,,person,"))[0]).toEqual(["Ada"]);
    const cases: [Actor, string, number][] = [
      [user(ada, ["people:read"]), "kinds=doc", 403],
      [user(ada, ["docs:read"]), "kinds=person", 403],
      [user(ada, ["chat:read"]), "q=ada", 403],
      [Actor.anonymous(), "q=ada", 401],
      [user(ada, ["admin"]), "kinds=task", 400],
    ];
    for (const [actor, query, expected] of cases) {
      const [status] = await fx.call(actor, "GET", `/api/v1/mentions/search?${query}`);
      expect(status, query).toBe(expected);
    }
    await fx.drop();
  });

  test("a_disabled_module_adds_nothing", async () => {
    const fx = await Fixture.create(false);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    fx.page("Team", "Ada notes", 0);
    expect(await fx.labels(user(ada, ["admin"]), "q=ada")).toEqual([["Ada"], null]);
    await fx.drop();
  });

  /** One test runs every hook case, since the registry is the process's. */
  // One database for the hook scenarios, built once; each scenario is its own test so none runs into the time limit.
  describe("a_module_hook_adds_its_kind_after_people_and_pages_as_the_caller", () => {
    let fx: Fixture | null = null;
    let ada = "";
    let all: Actor = Actor.anonymous();

    beforeAll(async () => {
      hooks.register(NO_NOTES);
      hooks.register(NOTES);
      fx = await Fixture.with(true, true);
      if (fx === null) return;
      ada = await fx.person("Ann A", "a@example.com");
      fx.page("Team", "Ann notes", 0);
      all = user(ada, ["people:read", "docs:read", "notes:read"]);
    }, 30_000);

    afterAll(async () => {
      await fx?.drop();
    });

    test("the hooks are found by kind", () => {
      expect(hooks.find("note")?.permission()).toBe("notes:read");
      expect(hooks.find("memo")).toBeUndefined();
    });

    test("hook hits come last", async () => {
      if (fx !== null) await hookHitsComeLast(fx, ada, all);
    });

    test("hook hits page on with the cursor", async () => {
      if (fx !== null) await hookHitsPageOn(fx, all);
    });

    test("hook refusals", async () => {
      if (fx !== null) await hookRefusals(fx, ada);
    });

    test("hook failures", async () => {
      if (fx !== null) await hookFailures(fx, all);
    });

    test("hook offsets past 2^53", async () => {
      if (fx !== null) await hookOffsetsPast2To53(fx, all);
    });

    test("a hook adds nothing while its module is off", async () => {
      await hookModulesOff();
    }, 30_000);
  });

  test("notify_tells_each_active_person_mentioned_once_except_the_writer", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    const mara = await fx.person("Mara", "mara@example.com");
    const carl = await fx.person("Carl", "carl@example.com");
    await fx.sql("UPDATE omz.people SET active = false WHERE id = $1", carl);
    const stranger = newId();
    const text =
      `@[Mara](person:${mara}) and [@Carl](person:${carl}), see @[Plan](doc:${stranger}). ` +
      `Me: @[Ada](person:${ada}) @[Who](person:${stranger}) @[Mara](person:${mara})`;
    const writer = user(ada, ["people:read"]);
    const [status, told] = await fx.call(writer, "POST", "/api/v1/mentions/notify", {
      text,
      url: "/docs/pages/1",
      title: " Plan ",
    });
    expect(status).toBe(200);
    expect(told).toEqual({ notified: [mara], skipped: [carl, ada, stranger] });
    const body = "@Mara and @Carl, see @Plan. Me: @Ada @Who @Mara";
    const data = { sender: ada, mention: true };
    expect(await fx.inbox()).toEqual([[mara, "module", "Ada mentioned you in Plan", body, "/docs/pages/1", ada, data]]);
    await fx.call(writer, "POST", "/api/v1/mentions/notify", {
      text: `@[Mara](person:${mara})`,
      url: "/chat",
      title: "  ",
    });
    expect((await fx.inbox())[1]?.[2]).toBe("Ada mentioned you");
    await fx.drop();
  });

  test("nobody_is_notified_while_notifications_are_off", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    const mara = await fx.person("Mara", "mara@example.com");
    await setState(fx.state, "notify", "disabled");
    const [status, told] = await fx.call(user(ada, ["people:read"]), "POST", "/api/v1/mentions/notify", {
      text: `@[Mara](person:${mara})`,
      url: "/chat",
    });
    expect(status).toBe(200);
    expect(told).toEqual({ notified: [], skipped: [mara] });
    expect(await fx.inbox()).toEqual([]);
    await fx.drop();
  });

  test("notify_refuses_what_it_cannot_do", async () => {
    const fx = await Fixture.create(true);
    if (fx === null) return;
    const ada = await fx.person("Ada", "ada@example.com");
    const twenty = Array.from({ length: 20 }, () => `@[X](person:${newId()}) `).join("");
    const writer = user(ada, ["people:read"]);
    const cases: [Actor, Json, number][] = [
      [writer, { text: twenty, url: "/x" }, 200],
      [writer, { text: `${twenty}@[Y](person:${ada})`, url: "/x" }, 400],
      [writer, { text: "hi", url: "https://example.org" }, 400],
      [writer, { text: "hi", url: "/x", extra: 1 }, 422],
      [user(ada, ["docs:read"]), { text: "hi", url: "/x" }, 403],
      [Actor.anonymous(), { text: "hi", url: "/x" }, 401],
    ];
    for (const [actor, input, expected] of cases) {
      const [status] = await fx.call(actor, "POST", "/api/v1/mentions/notify", input);
      expect(status, JSON.stringify(input)).toBe(expected);
    }
    expect(await fx.inbox()).toEqual([]);
    await fx.drop();
  });

  // Not in the Rust tests: the extractor and router cases the port must keep.

  test("search_query_fields_are_optional_or_default_as_serde_reads_them", () =>
    withFixture(async (fx) => {
      const ada = await fx.person("Ada", "ada@example.com");
      const reader = user(ada, ["people:read"]);
      // `q` is `#[serde(default)]`, the rest `Option`: none of them is needed; unknown keys are ignored.
      expect(await fx.labels(reader, "")).toEqual([["Ada"], null]);
      expect(await fx.labels(reader, "x=1")).toEqual([["Ada"], null]);
      // `kinds=` is `Some("")`: no kind at all, not every kind.
      const [status, page] = await fx.call(reader, "GET", "/api/v1/mentions/search?kinds=");
      expect(status).toBe(200);
      expect(page).toEqual({ items: [], next_cursor: null });
      // `next_cursor` is a plain `Option`: `null`, never left out.
      expect(Object.keys(page as object)).toEqual(["items", "next_cursor"]);
      expect(await fx.labels(reader, "limit=0")).toEqual([["Ada"], null]);
      // `limit` is a `u16`: empty, not a number, negative and past 65535 are refused by `Query`.
      for (const query of ["limit=", "limit=abc", "limit=-1", "limit=70000"]) {
        expect(outcome(await fx.call(reader, "GET", `/api/v1/mentions/search?${query}`)), query).toEqual([
          400,
          "bad_request",
          [],
        ]);
      }
    }));

  test("a_repeated_search_query_key_is_refused_as_serde_did", () =>
    withFixture(async (fx) => {
      const ada = await fx.person("Ada", "ada@example.com");
      const reader = user(ada, ["people:read"]);
      // Each key of `SearchParams` given twice (`q`, `kinds`, `limit`, `cursor`): serde's duplicate field.
      for (const query of ["q=a&q=b", "kinds=person&kinds=person", "limit=1&limit=2", "cursor=a&cursor=b"]) {
        expect(outcome(await fx.call(reader, "GET", `/api/v1/mentions/search?${query}`)), query).toEqual([
          400,
          "bad_request",
          [],
        ]);
      }
    }));

  test("cursor_offsets_reach_i64_max_as_rust_did", () =>
    withFixture(async (fx) => {
      const ada = await fx.person("Ada", "ada@example.com");
      const reader = user(ada, ["people:read"]);
      const empty = { items: [], next_cursor: null };
      // Past i64::MAX the offset fails Rust's `i64::try_from` (its message is the std library's, not compared).
      const refused = await fx.call(
        reader,
        "GET",
        `/api/v1/mentions/search?cursor=${cursorOf('{"kind":0,"offset":9223372036854775808}')}`,
      );
      expect(outcome(refused)).toEqual([400, "invalid_cursor", []]);
      for (const json of [
        '{"kind":0,"offset":9007199254740993}',
        '{"kind":1,"offset":0}',
        '{"kind":0,"offset":9223372036854775807}',
        '{"kind":18446744073709551615,"offset":18446744073709551615}',
      ]) {
        const [answer, page] = await fx.call(reader, "GET", `/api/v1/mentions/search?cursor=${cursorOf(json)}`);
        expect([json, answer, page]).toEqual([json, 200, empty]);
      }
    }));

  test("notify_body_fields_are_required_or_optional_as_serde_reads_them", () =>
    withFixture(async (fx) => {
      const ada = await fx.person("Ada", "ada@example.com");
      const mara = await fx.person("Mara", "mara@example.com");
      const writer = user(ada, ["people:read"]);
      const notify = "/api/v1/mentions/notify";
      // `title` is `Option` with `#[serde(default)]`: `null` and missing both read as `None`.
      for (const body of [
        { text: `@[Mara](person:${mara})`, url: "/a", title: null },
        { text: `@[Mara](person:${mara})`, url: "/b" },
      ]) {
        const [status, told] = await fx.call(writer, "POST", notify, body);
        expect([status, told]).toEqual([200, { notified: [mara], skipped: [] }]);
      }
      expect((await fx.inbox()).map((row) => [row[2], row[4]])).toEqual([
        ["Ada mentioned you", "/a"],
        ["Ada mentioned you", "/b"],
      ]);
      // `text` and `url` are required and not `Option`; `NotifyInput` denies unknown fields.
      for (const body of [
        '{"url":"/x"}',
        '{"text":"hi"}',
        '{"text":null,"url":"/x"}',
        '{"text":"hi","url":"/x","extra":1}',
      ]) {
        expect(outcome(await fx.raw(writer, "POST", notify, body)), body).toEqual([422, "invalid_body", []]);
      }
    }));

  test("extractor_errors_come_before_permission_checks", () =>
    withFixture(async (fx) => {
      const ada = await fx.person("Ada", "ada@example.com");
      const search = "/api/v1/mentions/search";
      // `null`: `Query`'s own refusal, 400 `bad_request` with no field keys (its message follows the library).
      const badLimit = null;
      // The hook test may have registered `note` in this process's registry.
      const unknownKind = `unknown kind \`memo\`; kinds are ${["person", "doc", ...hooks.all().map((hook) => hook.kind())].join(", ")}`;
      // `Query<SearchParams>` rejects before the handler checks who may read what.
      const cases: [Actor, string, number, string | null][] = [
        [Actor.anonymous(), "limit=abc", 400, badLimit],
        [user(ada, ["chat:read"]), "limit=abc", 400, badLimit],
        [user(ada, ["people:read"]), "kinds=doc&limit=abc", 400, badLimit],
        // In the handler: the kinds first, then the cursor.
        [user(ada, ["people:read"]), "kinds=doc&cursor=nonsense", 403, "missing permission docs:read"],
        [user(ada, ["admin"]), "kinds=memo&cursor=nonsense", 400, unknownKind],
        [Actor.anonymous(), "cursor=nonsense", 401, "sign-in required"],
      ];
      for (const [actor, query, status, message] of cases) {
        const answer = await fx.call(actor, "GET", `${search}?${query}`);
        if (message === null) {
          expect([query, ...outcome(answer)]).toEqual([query, status, "bad_request", []]);
        } else {
          expect([query, ...refusal(answer)]).toEqual([query, status, message]);
        }
      }
      // `Json<NotifyInput>` rejects before `people:read` and the caller's person are checked.
      const notify = "/api/v1/mentions/notify";
      for (const actor of [Actor.anonymous(), user(ada, ["docs:read"])]) {
        expect(outcome(await fx.raw(actor, "POST", notify, '{"text":"hi","url":"/x"}', null))).toEqual([
          415,
          "unsupported_media_type",
          [],
        ]);
        for (const body of ['{"url":"/x"}', '{"text":"hi","url":"/x","extra":1}', '{"text":1,"url":"/x"}', "{"]) {
          const [answer, error] = await fx.raw(actor, "POST", notify, body);
          expect([body, answer, (error as { error: { code: string } }).error.code]).toEqual([
            body,
            body === "{" ? 400 : 422,
            body === "{" ? "bad_request" : "invalid_body",
          ]);
        }
      }
      // Then the handler: the permission before the url and the mentions.
      expect(refusal(await fx.call(user(ada, ["docs:read"]), "POST", notify, { text: "hi", url: "x" }))).toEqual([
        403,
        "missing permission people:read",
      ]);
      expect(await fx.inbox()).toEqual([]);
    }));

  test("a_known_path_with_another_method_is_405_from_the_core_router", async () => {
    const state = testState([spec(), notifySpec(), stub("people", true), stub("docs", true)]);
    const app = router(state);
    for (const [method, uri, allow] of [
      ["DELETE", "/api/v1/mentions/search", "GET,HEAD"],
      ["POST", "/api/v1/mentions/search", "GET,HEAD"],
      ["GET", "/api/v1/mentions/notify", "POST"],
      ["PUT", "/api/v1/mentions/notify", "POST"],
    ] as const) {
      const response = await app.request(uri, { method });
      expect([method, uri, response.status, response.headers.get("allow")]).toEqual([method, uri, 405, allow]);
      expect(await response.text()).toBe("");
    }
  });
});
