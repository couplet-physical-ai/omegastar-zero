import { describe, expect, test } from "bun:test";

import { ListQuery, NIL_UUID } from "../../../../core/index.ts";
import { backlinks } from "../backlinks.ts";
import { ANA, BO, CHEN, person, RW, TestDb, user } from "../search/fixture.ts";
import { COUNT_CAP, LabelFilter, type LabelCounts, labelPages, labels, type PageRefs } from "./index.ts";

// oxlint-disable-next-line typescript/no-explicit-any
type Any = any;

function jsonRequest(method: string, path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function list(limit: number, cursor: string | null): ListQuery {
  return new ListQuery({ limit, cursor: cursor ?? undefined });
}

async function count(db: TestDb, sql: string): Promise<number> {
  const rows = (await db.state.db().sql.unsafe(sql)) as unknown as { count: number | string }[];
  return Number(rows[0]?.count);
}

const seen = (found: LabelCounts) => found.items.map((label) => [label.name, label.count]);
const titles = (found: PageRefs) => found.items.map((page) => page.title);

describe("labels pg", () => {
  test("editors set add and remove labels and viewers cannot", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 3],
        [person(BO), 1],
      ]);
      const page = await db.page(eng, "Plan", "");
      const path = `/api/v1/docs/pages/${page}/labels`;
      let [status, body]: [number, Any] = await db.call(
        user(ANA, RW),
        jsonRequest("PUT", path, { labels: ["Road", "q4", "road"] }),
      );
      expect(status).toBe(200);
      expect(body.labels).toEqual(["q4", "road"]);
      [, body] = await db.call(user(ANA, RW), jsonRequest("POST", path, { name: " Ops " }));
      expect(body.labels).toEqual(["ops", "q4", "road"]);
      [, body] = await db.call(user(ANA, RW), new Request(`http://localhost${path}/Q4`, { method: "DELETE" }));
      expect(body.labels).toEqual(["ops", "road"]);
      [, body] = await db.call(user(ANA, RW), jsonRequest("PUT", path, { labels: ["road"] }));
      expect(body.labels).toEqual(["road"]);
      const audits = await count(db, "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_labels_changed'");
      const [, unchanged]: [number, Any] = await db.call(
        user(ANA, RW),
        jsonRequest("PUT", path, { labels: ["road"] }),
      );
      expect(unchanged.labels).toEqual(["road"]);
      const after = await count(db, "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_labels_changed'");
      expect([audits, after]).toEqual([4, 4]);

      [status] = await db.call(user(BO, RW), jsonRequest("POST", path, { name: "x" }));
      expect(status).toBe(403);
      [status] = await db.call(user(CHEN, RW), jsonRequest("POST", path, { name: "x" }));
      expect(status).toBe(404);
      [status, body] = await db.call(user(ANA, RW), jsonRequest("POST", path, { name: "a b" }));
      expect([status, body.error.code]).toEqual([400, "docs_label_invalid"]);
      [status] = await db.call(user(ANA, ["docs:read"]), jsonRequest("POST", path, { name: "x" }));
      expect(status).toBe(403);
      await db.exec(`UPDATE omz.docs_spaces SET archived_at = now() WHERE id = '${eng.id}'`);
      [status] = await db.call(user(ANA, RW), jsonRequest("POST", path, { name: "x" }));
      expect(status).toBe(409);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("a page carries at most a hundred labels", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const page = await db.page(eng, "Plan", "");
      const path = `/api/v1/docs/pages/${page}/labels`;
      const hundred = Array.from({ length: 100 }, (_, n) => `l${String(n).padStart(3, "0")}`);
      let [status, body]: [number, Any] = await db.call(user(ANA, RW), jsonRequest("PUT", path, { labels: hundred }));
      expect(status).toBe(200);
      [status, body] = await db.call(user(ANA, RW), jsonRequest("POST", path, { name: "one-more" }));
      expect(status).toBe(400);
      [, body] = await db.call(user(ANA, RW), jsonRequest("POST", path, { name: "l000" }));
      expect(body.labels.length).toBe(100);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("label lists count only visible pages", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 1],
        [person(BO), 1],
      ]);
      const secret = await db.acl([[person(ANA), 1]]);
      const open = await db.page(eng, "Open", "");
      const hidden = await db.pageIn(eng, secret, null, ["Hidden", ""]);
      const trashed = await db.page(eng, "Trashed", "");
      await db.exec(
        `INSERT INTO omz.docs_labels (name) VALUES ('road'), ('secret'), ('a_b'), ('axb'); \
INSERT INTO omz.docs_page_labels (page_id, label_id) \
SELECT '${open}'::uuid, id FROM omz.docs_labels WHERE name IN ('road', 'a_b', 'axb') \
UNION ALL SELECT '${hidden}'::uuid, id FROM omz.docs_labels WHERE name IN ('road', 'secret') \
UNION ALL SELECT '${trashed}'::uuid, id FROM omz.docs_labels WHERE name = 'road'; \
UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = '${trashed}';`,
      );
      const ana = await db.caller(ANA, RW);
      const bo = await db.caller(BO, RW);
      const all = LabelFilter.default();
      expect(seen(await labels(db.state, ana, list(50, null), all))).toEqual([
        ["a_b", 1],
        ["axb", 1],
        ["road", 2],
        ["secret", 1],
      ]);
      expect(seen(await labels(db.state, bo, list(50, null), all))).toEqual([
        ["a_b", 1],
        ["axb", 1],
        ["road", 1],
      ]);
      const prefixed: LabelFilter = { q: " A_" };
      expect(seen(await labels(db.state, bo, list(50, null), prefixed))).toEqual([["a_b", 1]]);
      const first = await labels(db.state, ana, list(2, null), all);
      expect(first.items.length).toBe(2);
      const rest = await labels(db.state, ana, list(2, first.next_cursor), all);
      expect(seen(rest)).toEqual([
        ["road", 2],
        ["secret", 1],
      ]);
      expect(rest.next_cursor).toBeNull();

      expect(titles(await labelPages(db.state, ana, " ROAD", list(50, null)))).toEqual(["Hidden", "Open"]);
      expect(titles(await labelPages(db.state, bo, "road", list(50, null)))).toEqual(["Open"]);
      const one = await labelPages(db.state, ana, "road", list(1, null));
      expect(titles(one)).toEqual(["Hidden"]);
      const next = await labelPages(db.state, ana, "road", list(1, one.next_cursor));
      expect([titles(next), next.next_cursor]).toEqual([["Open"], null]);
      let [status, body]: [number, Any] = await db.get(user(BO, RW), "/api/v1/docs/labels?q=ro");
      expect([status, body.items[0].name]).toEqual([200, "road"]);
      [status, body] = await db.get(user(BO, RW), "/api/v1/docs/labels/road/pages");
      expect([status, body.items[0].space_key]).toEqual([200, "ENG"]);
      [status] = await db.get(user(BO, []), "/api/v1/docs/labels");
      expect(status).toBe(403);
      [status] = await db.get(user(BO, []), "/api/v1/docs/labels/road/pages");
      expect(status).toBe(403);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("counts stop at the cap", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [[person(ANA), 1]]);
      await db.exec(
        `INSERT INTO omz.docs_labels (name) VALUES ('many'), ('cap'); \
INSERT INTO omz.docs_pages (space_id, position, title, acl_id) \
SELECT '${eng.id}', 'p' || n, 'P' || n, '${eng.acl}' FROM generate_series(1, ${COUNT_CAP + 1}) n; \
INSERT INTO omz.docs_page_labels (page_id, label_id) \
SELECT p.id, l.id FROM omz.docs_pages p, omz.docs_labels l WHERE l.name = 'many'; \
INSERT INTO omz.docs_page_labels (page_id, label_id) \
SELECT p.id, l.id FROM (SELECT id FROM omz.docs_pages LIMIT ${COUNT_CAP}) p, omz.docs_labels l \
WHERE l.name = 'cap';`,
      );
      const ana = await db.caller(ANA, RW);
      const found = await labels(db.state, ana, list(50, null), LabelFilter.default());
      const got = found.items.map((label) => [label.name, label.count, label.count_capped]);
      expect(got).toEqual([
        ["cap", COUNT_CAP, false],
        ["many", COUNT_CAP, true],
      ]);
    } finally {
      await db.close();
    }
  }, 60_000);

  test("backlinks list visible linking pages once", async () => {
    const db = await TestDb.create();
    if (db === null) return;
    try {
      const eng = await db.space("ENG", [
        [person(ANA), 1],
        [person(BO), 1],
      ]);
      const secret = await db.acl([[person(ANA), 1]]);
      const target = await db.page(eng, "Target", "");
      const linker = await db.page(eng, "Linker", "");
      const includer = await db.page(eng, "Includer", "");
      const hidden = await db.pageIn(eng, secret, null, ["Hidden", ""]);
      const urlOnly = await db.page(eng, "Url only", "");
      await db.exec(
        `INSERT INTO omz.docs_page_links (from_page, target, kind, to_page) VALUES \
('${linker}', 'page:${target}', 'page', '${target}'), \
('${linker}', 'page:${target}#b', 'page', '${target}'), \
('${includer}', 'include:${target}', 'include', '${target}'), \
('${hidden}', 'page:${target}', 'page', '${target}'), \
('${target}', 'page:${target}', 'page', '${target}'), \
('${urlOnly}', 'url:https://x', 'url', '${target}');`,
      );
      const ana = await db.caller(ANA, RW);
      const bo = await db.caller(BO, RW);
      expect(titles(await backlinks(db.state, ana, target, list(50, null)))).toEqual(["Hidden", "Includer", "Linker"]);
      expect(titles(await backlinks(db.state, bo, target, list(50, null)))).toEqual(["Includer", "Linker"]);
      const first = await backlinks(db.state, bo, target, list(1, null));
      const next = await backlinks(db.state, bo, target, list(1, first.next_cursor));
      expect([titles(first), titles(next), next.next_cursor]).toEqual([["Includer"], ["Linker"], null]);
      const chen = await db.caller(CHEN, RW);
      let failed = false;
      try {
        await backlinks(db.state, chen, target, list(50, null));
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      let [status, body]: [number, Any] = await db.get(user(BO, RW), `/api/v1/docs/pages/${target}/backlinks`);
      expect([status, body.items.length]).toEqual([200, 2]);
      [status] = await db.get(user(CHEN, RW), `/api/v1/docs/pages/${target}/backlinks`);
      expect(status).toBe(404);
      [status] = await db.get(user(BO, []), `/api/v1/docs/pages/${NIL_UUID}/backlinks`);
      expect(status).toBe(403);
    } finally {
      await db.close();
    }
  }, 60_000);
});
