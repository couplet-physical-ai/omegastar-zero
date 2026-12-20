import { describe, expect, test } from "bun:test";

import { Config, nowTimestamp, OmzError, timestampFromMicros, timestampMicros } from "../../../../core/index.ts";

import { ANA, BO, CHEN, GONE, person, RW, TestDb, user } from "./fixture.ts";
import { busy, In, QuickQuery, search, SearchQuery, type SearchResults, Trigrams } from "./index.ts";
import { quick } from "./quick.ts";
import { cancellable } from "./sql.ts";

/** Blocks `pg_trgm` the way an external database without contrib would: its function name is taken. */
const NO_TRGM =
  "CREATE SCHEMA omz; " +
  "CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'";

function query(q: string): SearchQuery {
  return { ...SearchQuery.default(), q };
}

function titles(found: SearchResults): string[] {
  return found.items.map((hit) => hit.page.title);
}

function sorted(values: string[]): string[] {
  return values.toSorted();
}

// Rust tuple order of `(f64, Uuid)`.
function greater(a: [number, string], b: [number, string]): boolean {
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

function ask(q: string, space: string | null): QuickQuery {
  return { q, space, limit: null };
}

describe("search pg", () => {
  test("search finds only pages the caller can view and ranks titles first", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 3],
        [person(BO), 1],
      ]);
      const ops = await db.space("OPS", [[person(CHEN), 4]]);
      await db.page(eng, "Release checklist", "steps before a release");
      await db.page(eng, "Notes", "the release train leaves on friday");
      await db.page(ops, "Release secrets", "hidden release plan");
      const restricted = await db.acl([[person(ANA), 4]]);
      await db.pageIn(eng, restricted, null, ["Release draft", "only ana"]);

      const ana = await db.caller(ANA, RW);
      const found = await search(db.state, ana, query("release"));
      expect(found.fuzzy).toBe("trigram");
      expect(found.items.length).toBe(3);
      const last = found.items.at(-1)!;
      expect(last.page.title).toBe("Notes");
      expect(last.matched).toBe("body");
      const first = found.items[0]!;
      expect(first.matched).toBe("title");
      expect(first.title_highlights).toEqual([[0, 7]]);
      expect(first.page.space_key).toBe("ENG");
      expect(first.page.space_name).toBe("ENG space");
      expect((first.author as Record<string, unknown>)["name"]).toBe("Ana");
      const snippet = last.snippet!;
      expect(snippet.text).toBe("the release train leaves on friday");
      expect(snippet.highlights).toEqual([[4, 11]]);

      const bo = await db.caller(BO, RW);
      expect(sorted(titles(await search(db.state, bo, query("release"))))).toEqual(["Notes", "Release checklist"]);
      const chen = await db.caller(CHEN, RW);
      expect(titles(await search(db.state, chen, query("release")))).toEqual(["Release secrets"]);
      const admin = await db.caller(BO, ["docs:read", "admin"]);
      expect((await search(db.state, admin, query("release"))).items.length).toBe(4);
    } finally {
      await db.close();
    }
  });

  test("trashed pages deleted spaces and others personal spaces never match", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [["everyone", 1]]);
      const gone = await db.space("OLD", [["everyone", 1]]);
      const trashed = await db.page(eng, "Budget trashed", "");
      await db.page(eng, "Budget live", "");
      await db.page(gone, "Budget old", "");
      const mine = await db.acl([[person(ANA), 4]]);
      await db
        .pool()
        .unsafe(
          "INSERT INTO omz.docs_spaces (key, name, acl_id, kind, owner_id) VALUES ('~ana', 'Ana', $1, 'personal', $2)",
          [mine, ANA],
        );
      await db.exec(
        `UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '${trashed}'; ` +
          "UPDATE omz.docs_spaces SET deleted_at = now() WHERE key = 'OLD'; " +
          "INSERT INTO omz.docs_pages (space_id, position, title, acl_id) " +
          "SELECT id, 'a', 'Budget mine', acl_id FROM omz.docs_spaces WHERE key = '~ana';",
      );
      const bo = await db.caller(BO, RW);
      expect(titles(await search(db.state, bo, query("budget")))).toEqual(["Budget live"]);
      const admin = await db.caller(BO, ["docs:read", "admin"]);
      expect(titles(await search(db.state, admin, query("budget")))).toEqual(["Budget live"]);
      const ana = await db.caller(ANA, RW);
      expect(sorted(titles(await search(db.state, ana, query("budget"))))).toEqual(["Budget live", "Budget mine"]);
    } finally {
      await db.close();
    }
  });

  test("filters narrow by space label author time and place", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [["everyone", 1]]);
      const ops = await db.space("OPS", [["everyone", 1]]);
      const tagged = await db.page(eng, "Plan alpha", "");
      await db.page(ops, "Plan beta", "");
      const byBo = await db.page(eng, "Plan gamma", "body plan");
      const bodyOnly = await db.page(eng, "Other", "a plan in the body");
      await db.exec(
        "INSERT INTO omz.docs_labels (name) VALUES ('road'); " +
          `INSERT INTO omz.docs_page_labels (page_id, label_id) SELECT '${tagged}', id FROM omz.docs_labels; ` +
          `UPDATE omz.docs_pages SET created_by = '${BO}' WHERE id = '${byBo}'; ` +
          `UPDATE omz.docs_pages SET edited_at = now() - interval '2 days' WHERE id <> '${bodyOnly}';`,
      );
      const ana = await db.caller(ANA, RW);
      const run = async (q: SearchQuery) => sorted(titles(await search(db.state, ana, q)));
      const spaced = query("plan");
      spaced.space = ["OPS"];
      expect(await run(spaced)).toEqual(["Plan beta"]);
      const labelled = query("plan");
      labelled.label = ["Road"];
      expect(await run(labelled)).toEqual(["Plan alpha"]);
      const authored = query("plan");
      authored.author = "BO@example.org";
      expect(await run(authored)).toEqual(["Plan gamma"]);
      const byId = query("plan");
      byId.author = BO;
      expect(await run(byId)).toEqual(["Plan gamma"]);
      const nobody = query("plan");
      nobody.author = GONE;
      expect(await run(nobody)).toEqual([]);
      const recent = query("plan");
      recent.updated_after = timestampFromMicros(timestampMicros(nowTimestamp()) - 86_400_000_000n);
      expect(await run(recent)).toEqual(["Other"]);
      const titled = query("plan");
      titled.scope = In.Title;
      expect(await run(titled)).toEqual(["Plan alpha", "Plan beta", "Plan gamma"]);
      const bodied = query("plan");
      bodied.scope = In.Body;
      expect(await run(bodied)).toEqual(["Other", "Plan gamma"]);
    } finally {
      await db.close();
    }
  });

  test("pages follow the cursor without repeats", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [["everyone", 1]]);
      for (let n = 0; n < 7; n += 1) {
        await db.page(eng, `Runbook ${n}`, "runbook ".repeat(n + 1));
      }
      const ana = await db.caller(ANA, RW);
      let cursor: string | null = null;
      const seen: [number, string][] = [];
      for (let i = 0; i < 10; i += 1) {
        const page = query("runbook");
        page.limit = 3;
        page.cursor = cursor;
        const found = await search(db.state, ana, page);
        expect(found.items.length).toBeLessThanOrEqual(3);
        expect(found.partial).toBe(false);
        seen.push(...found.items.map((hit): [number, string] => [hit.score, hit.page.id]));
        cursor = found.next_cursor;
        if (cursor === null) break;
      }
      expect(seen.length).toBe(7);
      expect(seen.slice(1).every((b, i) => greater(seen[i]!, b))).toBe(true);
    } finally {
      await db.close();
    }
  });

  test("a typo matches titles only when no words match", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [["everyone", 1]]);
      const hidden = await db.acl([[person(CHEN), 4]]);
      await db.page(eng, "Onboarding guide", "");
      await db.pageIn(eng, hidden, null, ["Onboarding secrets", ""]);
      await db.page(eng, "Unrelated", "");
      const ana = await db.caller(ANA, RW);
      const found = await search(db.state, ana, query("onboardng"));
      expect(titles(found)).toEqual(["Onboarding guide"]);
      expect(found.items[0]!.matched).toBe("title");
      expect((await search(db.state, ana, query('"onboardng"'))).items).toEqual([]);
      const body = query("onboardng");
      body.scope = In.Body;
      expect((await search(db.state, ana, body)).items).toEqual([]);
    } finally {
      await db.close();
    }
  });

  test("without pg_trgm typos fall back to a title match", async () => {
    const db = await TestDb.createWith(Config.default(), NO_TRGM);
    if (db === null) return;
    try {
      expect((await Trigrams.detect(db.pool())).equals(Trigrams.Ilike)).toBe(true);
      const eng = await db.space("ENG", [["everyone", 1]]);
      const hidden = await db.acl([[person(CHEN), 4]]);
      await db.page(eng, "Onboarding_guide", "");
      await db.page(eng, "Board games", "");
      await db.pageIn(eng, hidden, null, ["Boarding secrets", ""]);
      const ana = await db.caller(ANA, RW);
      const found = await search(db.state, ana, query("boardi"));
      expect(found.fuzzy).toBe("ilike");
      expect(titles(found)).toEqual(["Onboarding_guide"]);
      expect(found.items[0]!.matched).toBe("title");
      expect((await search(db.state, ana, query("o_b"))).items).toEqual([]);
      const words = await search(db.state, ana, query("games"));
      expect(titles(words)).toEqual(["Board games"]);
      const quickFound = await quick(db.state, ana, { ...QuickQuery.default(), q: "board" });
      expect(quickFound.items.map((hit) => hit.title)).toEqual(["Board games", "Onboarding_guide"]);
    } finally {
      await db.close();
    }
  });

  test("quick find puts prefixes first tolerates typos and masks hidden parents", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 1]]);
      const ops = await db.space("OPS", [[person(ANA), 1]]);
      const secret = await db.acl([[person(CHEN), 4]]);
      const parent = await db.pageIn(eng, secret, null, ["Secret parent", ""]);
      const openParent = await db.page(eng, "Handbook", "");
      await db.pageIn(eng, eng.acl, parent, ["Deploy notes", ""]);
      await db.pageIn(eng, eng.acl, openParent, ["How we deploy", ""]);
      await db.page(ops, "Deploy ops", "");
      await db.page(eng, "Dpeloy typo target", "");
      const ana = await db.caller(ANA, RW);
      const found = await quick(db.state, ana, ask("deploy", null));
      const names = found.items.map((hit): [string, string | null] => [hit.title, hit.parent_title]);
      expect(names[0]?.[0].startsWith("Deploy")).toBe(true);
      expect(names).toContainEqual(["Deploy notes", null]);
      expect(names).toContainEqual(["How we deploy", "Handbook"]);
      expect(names.some((n) => n[0] === "Secret parent")).toBe(false);
      const prefixLast = names.findLastIndex((n) => n[0].startsWith("Deploy"));
      const containsFirst = names.findIndex((n) => n[0] === "How we deploy");
      expect(prefixLast).toBeGreaterThanOrEqual(0);
      expect(prefixLast).toBeLessThan(containsFirst);
      const onlyOps = await quick(db.state, ana, ask("deploy", "OPS"));
      expect(onlyOps.items.length).toBe(1);
      const typo = await quick(db.state, ana, ask("deploi", null));
      expect(typo.items.length).not.toBe(0);
      const blank = await quick(db.state, ana, { ...QuickQuery.default(), limit: 2 });
      expect(blank.items.length).toBe(2);
      const all = await quick(db.state, ana, { ...QuickQuery.default(), limit: 99 });
      expect(all.items.length).toBe(5);
    } finally {
      await db.close();
    }
  });

  test("the routes check the scope parse repeats and refuse blank queries", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [["everyone", 1]]);
      const ops = await db.space("OPS", [["everyone", 1]]);
      await db.page(eng, "Plan one", "");
      await db.page(ops, "Plan two", "");
      const ana = user(ANA, RW);
      let [status, body] = await db.get(ana, "/api/v1/docs/search?q=plan&space=ENG&space=OPS&limit=1");
      expect(status).toBe(200);
      expect(body["items"].length).toBe(1);
      expect(typeof body["next_cursor"]).toBe("string");
      [status, body] = await db.get(ana, "/api/v1/docs/search?q=%20");
      expect([status, body["error"]["code"]]).toEqual([400, "docs_bad_query"]);
      [status] = await db.get(user(ANA, []), "/api/v1/docs/search?q=plan");
      expect(status).toBe(403);
      [status, body] = await db.get(ana, "/api/v1/docs/search/quick?q=plan");
      expect([status, body["items"].length]).toEqual([200, 2]);
      [status, body] = await db.get(ana, "/api/v1/docs/quick?q=plan&space=OPS");
      expect([status, body["items"].length]).toEqual([200, 1]);
      [status] = await db.get(user(ANA, []), "/api/v1/docs/search/quick?q=plan");
      expect(status).toBe(403);
    } finally {
      await db.close();
    }
  });

  test("a statement past its budget is a busy search", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const conn = await db.pool().reserve();
      let timedOut: unknown = null;
      try {
        await conn.unsafe("SET statement_timeout = '10ms'; SELECT pg_sleep(1)");
      } catch (error) {
        timedOut = error;
      }
      expect(timedOut).not.toBeNull();
      expect(busy(OmzError.db(timedOut)).body().error.code).toBe("docs_search_busy");
      let other: unknown = null;
      try {
        await conn.unsafe("SELECT 1/0");
      } catch (error) {
        other = error;
      }
      expect(other).not.toBeNull();
      expect(busy(OmzError.db(other)).body().error.code).not.toBe("docs_search_busy");
      expect(busy(OmzError.unauthorized()).status()).toBe(401);
      conn.release();
    } finally {
      await db.close();
    }
  });

  // Beyond the Rust tests: axum drops a handler whose client went away; the statements stop with it.
  test("a search whose client went away stops its statements", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      await db.page(eng, "Release checklist", "steps");
      const ana = await db.caller(ANA, RW);
      const reason = new Error("client gone");
      await expect(search(db.state, ana, query("release"), AbortSignal.abort(reason))).rejects.toBe(reason);
      await expect(quick(db.state, ana, ask("rel", null), AbortSignal.abort(reason))).rejects.toBe(reason);
      // A running statement is cancelled on the server, not left to finish.
      const gone = new AbortController();
      const started = performance.now();
      const sleeping = cancellable(db.pool().unsafe("SELECT pg_sleep(5)"), gone.signal);
      setTimeout(() => gone.abort(), 100);
      const error = await sleeping.then(
        () => null,
        (e: unknown) => e,
      );
      expect((error as { code?: string }).code).toBe("57014");
      expect(performance.now() - started).toBeLessThan(3000);
      // The connections stay usable.
      expect((await search(db.state, ana, query("release"))).items.length).toBe(1);
    } finally {
      await db.close();
    }
  });
});
