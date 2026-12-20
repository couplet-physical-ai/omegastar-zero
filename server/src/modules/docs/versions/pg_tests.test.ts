import { describe, expect, test } from "bun:test";
import * as Y from "yjs";

import { jsonParam, ListQuery, OmzError } from "../../../core/index.ts";
import { ANA, BO, CHEN, RW, type Space, type TestDb, TestDb as Db, person, user } from "../m3/search/fixture.ts";
import { Against, diff, list, read } from "../versions.ts";
import { ReadFormat, type VersionQuery } from "./query.ts";
import { restore } from "./restore.ts";

function para(id: string, text: string): unknown {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text }] };
}

function doc(blocks: unknown[]): unknown {
  return { type: "doc", content: blocks };
}

async function version(db: TestDb, page: string, n: number, title: string, content: unknown): Promise<void> {
  const pool = db.pool();
  await pool.unsafe(
    "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, author_id) " +
      "VALUES ($1, $2, 'auto', $3, $4, '\\x00', $2, $5)",
    // sqlx bound `n` as an i32 (int4); postgres.js needs the type to use $2 for both int4 and int8 columns.
    [page, pool.typed(n, 23), title, jsonParam(pool, content), ANA],
  );
}

async function setup(db: TestDb): Promise<[Space, string]> {
  const eng = await db.space("ENG", [
    [person(ANA), 3],
    [person(BO), 1],
  ]);
  const page = await db.page(eng, "Plan", "");
  for (let n = 1; n <= 3; n += 1) {
    await version(db, page, n, `Plan ${n}`, doc([para("block-a", `draft ${n}`)]));
  }
  return [eng, page];
}

function listQuery(limit: number, cursor: string | null): ListQuery {
  return new ListQuery({ limit, cursor: cursor ?? undefined });
}

/** The error `result` fails with (Rust `unwrap_err()`). */
async function failure(result: Promise<unknown>): Promise<OmzError> {
  try {
    await result;
  } catch (error) {
    return OmzError.from(error);
  }
  throw new Error("expected an error");
}

function request(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, init);
}

function yjsUpdate(text: string): Uint8Array {
  const ydoc = new Y.Doc();
  ydoc.getText("t").insert(0, text);
  return Y.encodeStateAsUpdate(ydoc);
}

function yjsText(state: Uint8Array): string {
  const ydoc = new Y.Doc();
  const body = ydoc.getText("t");
  Y.applyUpdate(ydoc, state);
  return body.toString();
}

function namedRequest(page: string, label: string): Request {
  return request(`/api/v1/docs/pages/${page}/versions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  });
}

async function count(db: TestDb, sql: string): Promise<number> {
  const rows = (await db.pool().unsafe(sql)) as unknown as { n: number | string }[];
  return Number(rows[0]?.n);
}

function unnameRequest(page: string, n: number): Request {
  return request(`/api/v1/docs/pages/${page}/versions/${n}/label`, { method: "DELETE" });
}

function ask(format: ReadFormat): VersionQuery {
  return { format, block_ids: null };
}

describe("versions pg", () => {
  test("versions list newest first and hide from outsiders", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, page] = await setup(db);
      const bo = await db.caller(BO, RW);
      const first = await list(db.state, bo, page, listQuery(2, null));
      expect(first.items.map((v) => v.number)).toEqual([3, 2]);
      expect((first.items[0]!.author as Record<string, unknown>)["name"]).toBe("Ana");
      const rest = await list(db.state, bo, page, listQuery(2, first.next_cursor));
      expect([rest.items.length, rest.next_cursor]).toEqual([1, null]);
      const chen = await db.caller(CHEN, RW);
      expect((await failure(list(db.state, chen, page, listQuery(2, null)))).status()).toBe(404);
      const [status, body] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions?limit=1`);
      expect([status, (body as { items: { number: number }[] }).items[0]?.number]).toEqual([200, 3]);
      const [forbidden] = await db.get(user(BO, []), `/api/v1/docs/pages/${page}/versions`);
      expect(forbidden).toBe(403);
    } finally {
      await db.close();
    }
  });

  test("a version reads in every format with only visible link titles", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [eng, page] = await setup(db);
      const secret = await db.acl([[person(ANA), 1]]);
      const open = await db.page(eng, "Open target", "");
      const hidden = await db.pageIn(eng, secret, null, ["Hidden target", ""]);
      const linked = doc([
        para("block-a", "intro"),
        {
          type: "paragraph",
          attrs: { blockId: "block-b" },
          content: [
            { type: "pageLink", attrs: { pageId: open } },
            { type: "pageLink", attrs: { pageId: hidden } },
          ],
        },
      ]);
      await version(db, page, 4, "Linked", linked);
      const bo = await db.caller(BO, RW);
      const ana = await db.caller(ANA, RW);
      const none: VersionQuery = { format: null, block_ids: null };
      const jsonRead = await read(db.state, bo, page, 4, none);
      expect([jsonRead.format, jsonRead.content]).toEqual([ReadFormat.Json, linked]);
      const plainText = await read(db.state, bo, page, 1, ask(ReadFormat.Text));
      expect((plainText.content as string).trim()).toBe("draft 1");
      const markdown = (await read(db.state, bo, page, 4, ask(ReadFormat.Markdown))).content as string;
      expect(markdown).toContain("<!-- b:block-a -->");
      expect(markdown).toContain("Open target");
      expect(markdown.includes("Hidden target")).toBe(false);
      const plain = await read(db.state, bo, page, 4, { format: ReadFormat.Markdown, block_ids: false });
      expect((plain.content as string).includes("<!-- b:")).toBe(false);
      const html = (await read(db.state, ana, page, 4, ask(ReadFormat.Html))).content as string;
      expect(html.includes("Open target") && html.includes("Hidden target")).toBe(true);
      expect((await failure(read(db.state, bo, page, 9, none))).status()).toBe(404);
      const [status, body] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/2?format=text`);
      const got = body as Record<string, unknown>;
      expect([status, got["title"], got["format"]]).toEqual([200, "Plan 2", "text"]);
    } finally {
      await db.close();
    }
  });

  test("diffs compare versions and the head", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, page] = await setup(db);
      const pool = db.pool();
      await pool.unsafe("UPDATE omz.docs_pages SET content_json = $2, title = 'Plan 3' WHERE id = $1", [
        page,
        jsonParam(pool, doc([para("block-a", "draft 3"), para("block-z", "added")])),
      ]);
      const bo = await db.caller(BO, RW);
      const between = await diff(db.state, bo, page, 1, Against.Version(2));
      expect([between.from, between.to, between.title_changed]).toEqual([1, 2, true]);
      const change = between.changes[0];
      expect([change?.kind, change?.block_id]).toEqual(["changed", "block-a"]);
      const head = await diff(db.state, bo, page, 3, Against.Head);
      expect([head.to, head.title_changed]).toEqual(["head", false]);
      expect(head.changes.map((c) => c.kind)).toEqual(["added"]);
      expect((await failure(diff(db.state, bo, page, 1, Against.Version(7)))).status()).toBe(404);
      const [status, body] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/1/diff?against=head`);
      expect([status, (body as Record<string, unknown>)["to"]]).toEqual([200, "head"]);
      const [status2, body2] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/1/diff?against=2`);
      expect([status2, (body2 as Record<string, unknown>)["to"]]).toEqual([200, 2]);
      const [status3] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/1/diff?against=x`);
      expect(status3).toBe(400);
    } finally {
      await db.close();
    }
  });





  test("a stored 1.0 reads back as 1.0 in every format", async () => {
    // jsonb holds integral floats (1.0, 50.0) as written; serde kept them as f64 and wrote them back as 1.0.
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, page] = await setup(db);
      const floats =
        '{"type": "doc", "content": [{"type": "heading", "attrs": {"level": 1.0, "blockId": "block-h"}, ' +
        '"content": [{"type": "text", "text": "Title"}]}, {"type": "columns", "attrs": {"blockId": "block-c"}, ' +
        '"content": [{"type": "column", "attrs": {"width": 50.0}, "content": [{"type": "paragraph", ' +
        '"attrs": {"blockId": "block-p"}, "content": [{"type": "text", "text": "left"}]}]}]}]}';
      await db.exec(
        "INSERT INTO omz.docs_page_versions (page_id, number, kind, title, content_json, state, content_rev, author_id) " +
          `VALUES ('${page}', 4, 'auto', 'Floats', '${floats}'::jsonb, '\\x00', 4, '${ANA}')`,
      );
      const raw = await db.respond(user(BO, RW), request(`/api/v1/docs/pages/${page}/versions/4`));
      expect(raw.status).toBe(200);
      const body = await raw.text();
      expect(body).toContain('"level":1.0');
      expect(body).toContain('"width":50.0');
      for (const format of ["text", "markdown", "html"]) {
        const [status, got] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/4?format=${format}`);
        expect(status).toBe(200);
        expect(String((got as Record<string, unknown>)["content"])).toContain("left");
      }
      const [status, diffed] = await db.get(user(BO, RW), `/api/v1/docs/pages/${page}/versions/3/diff?against=4`);
      expect(status).toBe(200);
      expect((diffed as Record<string, unknown>)["to"]).toBe(4);
    } finally {
      await db.close();
    }
  });

  test("a restore whose client is gone writes nothing", async () => {
    // axum dropped the handler's future on disconnect; the request's signal stops the restore before it writes.
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, page] = await setup(db);
      const gone = new AbortController();
      gone.abort();
      const caller = await db.caller(ANA, RW);
      await expect(restore(db.state, caller, page, 1, gone.signal)).rejects.toThrow();
      const rows = await db.pool().unsafe("SELECT count(*)::int4 AS n FROM omz.docs_page_versions WHERE page_id = $1", [
        page,
      ]);
      expect(rows[0]?.["n"]).toBe(3);
    } finally {
      await db.close();
    }
  });

  test("editors name versions that keep the yjs state", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [eng, page] = await setup(db);
      let [status, body] = await db.call(user(ANA, RW), namedRequest(page, "  Before review "));
      expect(status).toBe(201);
      const named = body as Record<string, unknown>;
      expect([named["number"], named["kind"], named["label"]]).toEqual([4, "named", "Before review"]);
      await db.pool().unsafe("DELETE FROM omz.docs_page_versions WHERE page_id = $1 AND number = 4", [page]);
      const fresh = await db.page(eng, "Fresh", "");
      await db
        .pool()
        .unsafe("INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, $2)", [
          fresh,
          Buffer.from(yjsUpdate("hello")),
        ]);
      [status, body] = await db.call(user(ANA, RW), namedRequest(fresh, "First"));
      expect([status, (body as Record<string, unknown>)["number"]]).toEqual([201, 1]);
      const states = (await db
        .pool()
        .unsafe("SELECT state FROM omz.docs_page_versions WHERE page_id = $1", [fresh])) as unknown as {
        state: Uint8Array;
      }[];
      expect(yjsText(new Uint8Array(states[0]?.state ?? []))).toBe("hello");
      [, body] = await db.call(user(ANA, RW), namedRequest(page, "After delete"));
      expect((body as Record<string, unknown>)["number"]).toBe(5);
      expect(await count(db, "SELECT count(*) AS n FROM omz.audit_log WHERE action = 'docs.version_named'")).toBe(3);
      [status, body] = await db.call(user(ANA, RW), namedRequest(page, " "));
      expect([status, ((body as Record<string, Record<string, unknown>>)["error"] ?? {})["code"]]).toEqual([
        400,
        "docs_version_label",
      ]);
      [status] = await db.call(user(ANA, RW), namedRequest(page, "x".repeat(201)));
      expect(status).toBe(400);
      [status] = await db.call(user(ANA, RW), namedRequest(page, "é".repeat(200)));
      expect(status).toBe(201);
      [status] = await db.call(user(BO, RW), namedRequest(page, "Mine"));
      expect(status).toBe(403);
      [status] = await db.call(user(CHEN, RW), namedRequest(page, "Mine"));
      expect(status).toBe(404);
      [status] = await db.call(user(ANA, ["docs:read"]), namedRequest(page, "Mine"));
      expect(status).toBe(403);
    } finally {
      await db.close();
    }
  });


  test("editors take a name off and the version stays", async () => {
    const db = await Db.create();
    if (db === null) {
      return;
    }
    try {
      const [, page] = await setup(db);
      let [status, body] = await db.call(user(ANA, RW), namedRequest(page, "Before review"));
      expect(status).toBe(201);
      [status] = await db.call(user(BO, RW), unnameRequest(page, 4));
      expect(status).toBe(403);
      [status] = await db.call(user(CHEN, RW), unnameRequest(page, 4));
      expect(status).toBe(404);
      [status] = await db.call(user(ANA, ["docs:read"]), unnameRequest(page, 4));
      expect(status).toBe(403);
      [status] = await db.call(user(ANA, RW), unnameRequest(page, 9));
      expect(status).toBe(404);
      [status, body] = await db.call(user(ANA, RW), unnameRequest(page, 4));
      expect(status).toBe(200);
      const got = body as Record<string, unknown>;
      expect([got["number"], got["kind"], got["label"]]).toEqual([4, "named", null]);
      [status, body] = await db.call(user(ANA, RW), unnameRequest(page, 4));
      expect([status, (body as Record<string, unknown>)["label"]]).toEqual([200, null]);
      const kept = (await db
        .pool()
        .unsafe("SELECT count(*) AS n, max(title) AS t FROM omz.docs_page_versions WHERE page_id = $1", [
          page,
        ])) as unknown as { n: number | string; t: string }[];
      expect([Number(kept[0]?.n), kept[0]?.t]).toEqual([4, "Plan 3"]);
      const audits = (await db
        .pool()
        .unsafe("SELECT data FROM omz.audit_log WHERE action = 'docs.version_unnamed'")) as unknown as {
        data: Record<string, unknown>;
      }[];
      expect(audits.length).toBe(1);
      expect(audits[0]?.data["label"]).toBe("Before review");
    } finally {
      await db.close();
    }
  });
});
