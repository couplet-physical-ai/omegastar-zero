// The PostgreSQL tests of `content_routes.rs` (Rust `content_routes/pg_tests.rs`).
import { expect, test } from "bun:test";

import * as decoding from "lib0/decoding";
import * as Y from "yjs";

import { F64 } from "../../../core/index.ts";
import { FRAGMENT, fromMarkdown, readFull, toText, writeY } from "../../../lib/docmodel/index.ts";
import * as content from "../content.ts";
import { counters } from "../health.ts";
import * as landed from "../landed.ts";
import * as live from "../live.ts";
import { ANA, BO, CHEN, type Json, RW, TestDb, person, user } from "../m3/search/fixture.ts";
import type { Author } from "../room/index.ts";
import { sleep } from "../sync.ts";

const SLOW = 120_000; // ms

function jsonRequest(method: string, path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function put(page: string, body: unknown): Request {
  return jsonRequest("PUT", `/api/v1/docs/pages/${page}/content`, body);
}

function ops(page: string, body: unknown): Request {
  return jsonRequest("POST", `/api/v1/docs/pages/${page}/ops`, body);
}

function restore(page: string, n: number): Request {
  return new Request(`http://localhost/api/v1/docs/pages/${page}/versions/${n}/restore`, { method: "POST" });
}

function markdown(text: string, baseRev: number | null): Json {
  return { format: "markdown", content: text, base_rev: baseRev };
}

async function setup(db: TestDb): Promise<string> {
  const eng = await db.space("ENG", [
    [person(ANA), 3],
    [person(BO), 1],
  ]);
  return db.page(eng, "Plan", "");
}

async function one<T>(db: TestDb, sql: string, params: unknown[]): Promise<T> {
  const rows = (await db.pool().unsafe(sql, params as never[])) as unknown as T[];
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`no row: ${sql}`);
  }
  return row;
}

async function textOf(db: TestDb, page: string): Promise<string> {
  return (await one<{ content_text: string }>(db, "SELECT content_text FROM omz.docs_pages WHERE id = $1", [page]))
    .content_text;
}

async function count(db: TestDb, sql: string, page: string): Promise<number> {
  return Number((await one<{ count: unknown }>(db, sql, [page])).count);
}

async function audits(db: TestDb, action: string, page: string): Promise<Json[]> {
  const rows = (await db
    .pool()
    .unsafe("SELECT data FROM omz.audit_log WHERE action = $1 AND target = $2 ORDER BY id", [
      action,
      `page:${page}`,
    ])) as unknown as { data: Json }[];
  return rows.map((r) => r.data);
}

async function inbox(db: TestDb, who: string, kind: string, page: string): Promise<number> {
  return Number(
    (
      await one<{ count: unknown }>(
        db,
        "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND kind = $2 AND data ->> 'page_id' = $3",
        [who, kind, page],
      )
    ).count,
  );
}

// Notices follow the derive, which a socket's own refresh may have run: wait for `want` of them.
async function eventually(db: TestDb, who: string, kind: string, page: string, want: number): Promise<number> {
  const until = Date.now() + 15_000;
  for (;;) {
    const got = await inbox(db, who, kind, page);
    if (got >= want || Date.now() > until) {
      return got;
    }
    await sleep(50);
  }
}

function rev(body: Json): number {
  const r = body["content_rev"];
  // An i64: a number, or a bigint when the reader kept it exact.
  if (typeof r !== "number" && typeof r !== "bigint") {
    throw new Error(`no content_rev: ${String(r)}`);
  }
  return Number(r);
}

function ana() {
  return user(ANA, RW);
}

async function withDb(f: (db: TestDb) => Promise<void>): Promise<void> {
  const db = await TestDb.create();
  if (db === null) {
    return;
  }
  try {
    await f(db);
  } finally {
    await db.close();
  }
}

test(
  "a content write names the rev it read and snapshots the head",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const [status, first] = await db.call(ana(), put(page, markdown("# Plan\n\nfirst words", null)));
      expect(status).toBe(200);
      // a blank head is not snapshotted
      expect([first["stored"], first["version"]]).toEqual([true, null]);
      expect(first["changed_blocks"] >= 1).toBe(true);
      expect(await textOf(db, page)).toContain("first words");
      const at = rev(first);
      let [s, body] = await db.call(ana(), put(page, markdown("second words", null)));
      expect([s, body["error"]["code"]]).toEqual([400, "docs_base_rev_required"]);
      [s, body] = await db.call(ana(), put(page, markdown("second words", at - 1)));
      expect([s, body["error"]["code"]]).toEqual([409, "docs_stale_rev"]);
      const [status2, second] = await db.call(ana(), put(page, markdown("second words", at)));
      expect(status2).toBe(200);
      expect(second["version"]).toBe(1);
      expect(rev(second)).toBe(at + 1);
      const kept = await one<{ kind: string; content_json: Json }>(
        db,
        "SELECT kind, content_json FROM omz.docs_page_versions WHERE page_id = $1 AND number = 1",
        [page],
      );
      expect(kept.kind).toBe("auto");
      expect(JSON.stringify(kept.content_json)).toContain("first words");
      const [status3, same] = await db.call(ana(), put(page, markdown("second words", rev(second))));
      expect(status3).toBe(200);
      expect([same["changed_blocks"], same["version"]]).toEqual([0, null]);
      expect(rev(same)).toBe(rev(second));
      const blind = {
        format: "html",
        content: "<p>third words</p>",
        overwrite: true,
        version_label: "Before third",
      };
      const [status4, third] = await db.call(ana(), put(page, blind));
      expect(status4).toBe(200);
      const label = await one<{ label: string | null }>(
        db,
        "SELECT label FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2",
        [page, typeof third["version"] === "number" ? third["version"] : null],
      );
      expect(label.label).toBe("Before third");
      expect(await textOf(db, page)).toContain("third words");
      await refusals(db, page);
    }),
  SLOW,
);

async function refusals(db: TestDb, page: string): Promise<void> {
  const [status] = await db.call(user(BO, RW), put(page, { content: "x", format: "markdown", overwrite: true }));
  expect(status).toBe(403);
  const bad = { content: { type: "nope" }, overwrite: true };
  const [s, body] = await db.call(ana(), put(page, bad));
  expect([s, body["error"]["code"]]).toEqual([400, "docs_invalid_content"]);
  const replaced = await audits(db, "docs.page_content_replaced", page);
  expect(replaced.length).toBe(3);
  expect(replaced.at(-1)["overwrite"]).toBe(true);
}

async function firstBlock(db: TestDb, page: string): Promise<string> {
  const row = await one<{ content_json: Json }>(db, "SELECT content_json FROM omz.docs_pages WHERE id = $1", [page]);
  return row.content_json["content"][0]["attrs"]["blockId"] as string;
}

test(
  "block ops edit by block id and check a rev only when sent",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const [, wrote] = await db.call(ana(), put(page, markdown("first\n\nlast", null)));
      const block = await firstBlock(db, page);
      const insert = [{ op: "insert_after", block_id: block, markdown: "middle" }];
      let [status, body] = await db.call(ana(), ops(page, { ops: insert }));
      expect(status).toBe(200);
      expect(body["applied"]).toBe(1);
      expect(body["block_ids"].length).toBe(1);
      expect(body["stored"]).toBe(true);
      expect(await textOf(db, page)).toContain("middle");
      const now = rev(body);
      expect(now > rev(wrote)).toBe(true);
      const stale = { ops: [{ op: "delete", block_id: block }], base_rev: now - 1 };
      [status, body] = await db.call(ana(), ops(page, stale));
      expect([status, body["error"]["code"]]).toEqual([409, "docs_stale_rev"]);
      const current = { ops: [{ op: "delete", block_id: block }], base_rev: now };
      [status, body] = await db.call(ana(), ops(page, current));
      expect(status).toBe(200);
      expect(await textOf(db, page)).not.toContain("first");
      const missing = { ops: [{ op: "delete", block_id: "no-such-block" }] };
      [status, body] = await db.call(ana(), ops(page, missing));
      expect([status, body["error"]["code"]]).toEqual([409, "docs_op_failed"]);
      [status] = await db.call(user(BO, RW), ops(page, { ops: insert }));
      expect(status).toBe(403);
      const applied = await audits(db, "docs.page_ops_applied", page);
      expect(applied.length).toBe(2);
      expect(applied[0]["inserted"]).toBe(1);
    }),
  SLOW,
);

function decoded(update: Json): Uint8Array {
  return new Uint8Array(Buffer.from(update as string, "base64"));
}

function pageText(ydoc: Y.Doc): string {
  return toText(readFull(ydoc.getXmlFragment(FRAGMENT)).doc);
}

function stateVectorOf(ydoc: Y.Doc): Map<number, number> {
  return Y.decodeStateVector(Y.encodeStateVector(ydoc));
}

test(
  "the state route answers what a state vector lacks",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      await db.call(user(ANA, RW), put(page, markdown("synced words", null)));
      const path = `/api/v1/docs/pages/${page}/state`;
      const [status, whole] = await db.get(user(BO, RW), path);
      expect(status).toBe(200);
      const client = new Y.Doc();
      Y.applyUpdate(client, decoded(whole["update"]));
      expect(pageText(client)).toContain("synced words");
      const sv = Buffer.from(Y.encodeStateVector(client))
        .toString("base64")
        .replaceAll("+", "%2B")
        .replaceAll("/", "%2F")
        .replaceAll("=", "%3D");
      const [status2, rest] = await db.get(user(BO, RW), `${path}?sv=${sv}`);
      expect(status2).toBe(200);
      const before = stateVectorOf(client);
      Y.applyUpdate(client, decoded(rest["update"]));
      // nothing was lacking
      expect(stateVectorOf(client)).toEqual(before);
      const [status3] = await db.get(user(CHEN, RW), path);
      expect(status3).toBe(404);
      const [status4, body] = await db.get(user(BO, RW), `${path}?sv=%2A%2A`);
      expect([status4, body["error"]["code"]]).toEqual([400, "docs_bad_state_vector"]);
    }),
  SLOW,
);

test(
  "a restore snapshots the head then writes the version back",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const [, first] = await db.call(ana(), put(page, markdown("version one", null)));
      const [, two] = await db.call(ana(), put(page, markdown("version two", rev(first))));
      expect(two["version"]).toBe(1);
      const [status, body] = await db.call(ana(), restore(page, 1));
      expect(status).toBe(200);
      expect(body["version"]).toBe(2);
      expect(body["stored"]).toBe(true);
      expect(rev(body)).toBe(rev(two) + 1);
      const text = await textOf(db, page);
      expect(text.includes("version one") && !text.includes("version two")).toBe(true);
      const snap = await one<{ kind: string; restored_from: number | null; content_json: Json }>(
        db,
        "SELECT kind, restored_from, content_json FROM omz.docs_page_versions WHERE page_id = $1 AND number = 2",
        [page],
      );
      expect([snap.kind, snap.restored_from]).toEqual(["restore", 1]);
      expect(JSON.stringify(snap.content_json)).toContain("version two");
      const restored = await audits(db, "docs.page_version_restored", page);
      expect(restored).toEqual([{ from: 1, version: 2 }]);
      const [status2, again] = await db.call(ana(), restore(page, 1));
      expect(status2).toBe(200);
      // a head that holds version 1 already is a no-op
      expect([again["version"], rev(again)]).toEqual([1, rev(body)]);
      const versions = await count(db, "SELECT count(*) FROM omz.docs_page_versions WHERE page_id = $1", page);
      expect(versions).toBe(2);
      const [status3] = await db.call(user(BO, RW), restore(page, 1));
      expect(status3).toBe(403);
      const [status4] = await db.call(ana(), restore(page, 99));
      expect(status4).toBe(404);
    }),
  SLOW,
);

test(
  "a saved mention tells a reader once and never an outsider",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      await db
        .pool()
        .unsafe("INSERT INTO omz.docs_watchers (person_id, target_kind, target_id) VALUES ($1, 'page', $2)", [
          BO,
          page,
        ]);
      const text = `ask @[Bo](person:${BO}) and @[Chen](person:${CHEN})`;
      const [status, first] = await db.call(ana(), put(page, markdown(text, null)));
      expect(status).toBe(200);
      expect(await eventually(db, BO, "docs.watch", page, 1)).toBe(1);
      expect(await inbox(db, BO, "docs.mention", page)).toBe(1);
      expect(await inbox(db, CHEN, "docs.mention", page)).toBe(0);
      expect(await inbox(db, ANA, "docs.watch", page)).toBe(0);
      await db.pool().unsafe("UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1", [BO]);
      const resaved = `${text}\n\nmore words`;
      const [status2] = await db.call(ana(), put(page, markdown(resaved, rev(first))));
      expect(status2).toBe(200);
      expect(await eventually(db, BO, "docs.watch", page, 2)).toBe(2);
      // a re-save tells nobody again
      expect(await inbox(db, BO, "docs.mention", page)).toBe(1);
      const fresh = {
        space_key: "ENG",
        title: "Fresh",
        format: "markdown",
        content: `ping @[Bo](person:${BO})`,
      };
      const [status3, created] = await db.call(ana(), jsonRequest("POST", "/api/v1/docs/pages", fresh));
      expect(status3).toBe(201);
      expect(await inbox(db, BO, "docs.mention", created["id"] as string)).toBe(1);
    }),
  SLOW,
);

test(
  "a stored write whose audit row fails is counted",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const writer = await db.caller(ANA, RW);
      const unaudited = () => counters(db.state).unaudited_writes;
      await landed.audit(db.state, writer, page, "docs.page_ops_applied", 1);
      expect(unaudited()).toBe(0);
      await db.state.db().sql.end({ timeout: 0 });
      await landed.audit(db.state, writer, page, "docs.page_ops_applied", 1);
      expect(unaudited()).toBe(1);
    }),
  SLOW,
);

// `Room::sync_step2` answers a y-protocol message (sync tag, step 2, the update): the update it carries.
function stepTwoUpdate(message: Uint8Array): Uint8Array {
  const d = decoding.createDecoder(message);
  decoding.readVarUint(d);
  decoding.readVarUint(d);
  return decoding.readVarUint8Array(d);
}

test(
  "a live edit tells the people it mentions as its author",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const room = live.room(db.state, page);
      const full = stepTwoUpdate(await room.syncStep2(new Map()));
      const local = new Y.Doc();
      Y.applyUpdate(local, full);
      const doc = fromMarkdown(`live @[Bo](person:${BO})`);
      const held = Y.encodeStateVector(local);
      local.transact(() => {
        writeY(local.getXmlFragment(FRAGMENT), doc);
      });
      const update = Y.encodeStateAsUpdate(local, held);
      const author: Author = { person: ANA, api_key: null, via_agent: false };
      await room.applyRemoteAs(7, author, update);
      expect(await eventually(db, BO, "docs.mention", page, 1)).toBe(1);
      const by = await one<{ updated_by: string | null }>(db, "SELECT updated_by FROM omz.docs_pages WHERE id = $1", [
        page,
      ]);
      expect(by.updated_by).toBe(ANA);
      // The derive goes on to the watch notices after the mention: the pool closes only once it has ended.
      expect(await room.store().derive().waitIdle(10_000)).toBe(true);
    }),
  SLOW,
);

test(
  "a live edit puts the page on its author's edited list",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const room = live.room(db.state, page);
      const local = new Y.Doc();
      Y.applyUpdate(local, stepTwoUpdate(await room.syncStep2(new Map())));
      const held = Y.encodeStateVector(local);
      local.transact(() => {
        writeY(local.getXmlFragment(FRAGMENT), fromMarkdown("an edit made live"));
      });
      const author: Author = { person: ANA, api_key: null, via_agent: false };
      await room.applyRemoteAs(7, author, Y.encodeStateAsUpdate(local, held));
      await room.waitFlushed(10_000);
      expect(await room.store().derive().waitIdle(10_000)).toBe(true);
      const edited = async (who: string): Promise<string[]> => {
        const [status, body] = await db.get(user(who, RW), "/api/v1/docs/recent?edited=true");
        expect(status).toBe(200);
        return ((body as Json).items as Json[]).map((v) => String(v.id));
      };
      expect(await edited(ANA)).toEqual([page]);
      expect(await edited(BO)).toEqual([]);
    }),
  SLOW,
);

// The checks below are this port's own (no Rust twin): requests whose status and code the Rust server gave.

function rawRequest(method: string, path: string, body: string): Request {
  return new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body });
}

test(
  "a body or query error answers before the page's permission check",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const bad = rawRequest("PUT", `/api/v1/docs/pages/${page}/content`, '{"content":1,"base_rev":1.0}');
      let [status, body] = await db.call(user(BO, RW), bad);
      // A float base_rev does not fit the i64 (the reader's own text).
      expect(status).toBe(422);
      [status, body] = await db.call(user(BO, RW), rawRequest("POST", `/api/v1/docs/pages/${page}/ops`, '{"ops":{}}'));
      expect(status).toBe(422);
      [status] = await db.call(user(BO, RW), put(page, { content: "x", format: "markdown", overwrite: true }));
      expect(status).toBe(403);
      const path = `/api/v1/docs/pages/${page}/state`;
      // A duplicate sv is refused (the query reader's own text).
      [status] = await db.get(user(CHEN, RW), `${path}?sv=AA&sv=AA`);
      expect(status).toBe(400);
      // The page check runs before the state vector is read.
      [status] = await db.get(user(CHEN, RW), `${path}?sv=%2A%2A`);
      expect(status).toBe(404);
      [status, body] = await db.get(user(BO, RW), `${path}?sv=`);
      expect([status, body["error"]["code"]]).toEqual([400, "docs_bad_state_vector"]);
    }),
  SLOW,
);

const COLUMNS =
  '{"type":"doc","content":[{"type":"columns","attrs":{"blockId":"colsAAAA"},"content":[' +
  '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","attrs":{"blockId":"paraAAAA"},"content":[{"type":"text","text":"left"}]}]},' +
  '{"type":"column","attrs":{"width":50.0},"content":[{"type":"paragraph","attrs":{"blockId":"paraBBBB"},"content":[{"type":"text","text":"right"}]}]}]}]}';

test(
  "a 50.0 attr is a float until the room holds it, then a whole number, as yrs serializes it",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const path = `/api/v1/docs/pages/${page}/content`;
      const [status, first] = await db.call(ana(), rawRequest("PUT", path, `{"content":${COLUMNS}}`));
      expect(status).toBe(200);
      expect(first["changed_blocks"] >= 1).toBe(true);
      const stored = await one<{ json: string }>(db, "SELECT content_json::text AS json FROM omz.docs_pages WHERE id = $1", [page]);
      // yrs `Any::Number(50.0)` serializes as the integer 50.
      expect(stored.json).toContain('"width": 50}');
      // The float differs from the room's whole number (serde Values compare 50.0 != 50): the block is changed.
      const floats = `{"content":${COLUMNS},"base_rev":${rev(first)}}`;
      const [status2, second] = await db.call(ana(), rawRequest("PUT", path, floats));
      expect([status2, second["changed_blocks"], second["version"]]).toEqual([200, 1, 1]);
      const ints = `{"content":${COLUMNS.replaceAll("50.0", "50")},"base_rev":${rev(second)}}`;
      const [status3, same] = await db.call(ana(), rawRequest("PUT", path, ints));
      expect([status3, same["changed_blocks"], same["version"], rev(same)]).toEqual([200, 0, null, rev(second)]);
    }),
  SLOW,
);

test(
  "an audit of a plain number keeps it as counts, a float included",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const writer = await db.caller(ANA, RW);
      await landed.audit(db.state, writer, page, "docs.page_ops_applied", new F64(1));
      await landed.audit(db.state, writer, page, "docs.page_ops_applied", { ops: 2, inserted: 0 });
      const rows = (await db
        .pool()
        .unsafe("SELECT data::text AS data FROM omz.audit_log WHERE action = $1 AND target = $2 ORDER BY id", [
          "docs.page_ops_applied",
          `page:${page}`,
        ])) as unknown as { data: string }[];
      expect(rows.map((r) => r.data)).toEqual(['{"counts": 1.0}', '{"ops": 2, "inserted": 0}']);
    }),
  SLOW,
);

test(
  "a write whose request is gone stops before it writes",
  () =>
    withDb(async (db) => {
      const page = await setup(db);
      const writer = await db.caller(ANA, RW);
      const gone = new AbortController();
      gone.abort(new Error("client gone"));
      const body: content.ContentIn = {
        format: "markdown",
        content: "never written",
        base_rev: null,
        overwrite: true,
        version_label: null,
      };
      let failed: unknown = null;
      try {
        await content.putContent(db.state, writer, page, body, gone.signal);
      } catch (e) {
        failed = e;
      }
      expect((failed as Error).message).toBe("client gone");
      const append = { ops: [{ op: "append" as const, markdown: "never added" }], base_rev: null };
      failed = null;
      try {
        await content.applyOps(db.state, writer, page, append, gone.signal);
      } catch (e) {
        failed = e;
      }
      expect((failed as Error).message).toBe("client gone");
      expect(await textOf(db, page)).toBe("");
      expect(await count(db, "SELECT count(*) FROM omz.docs_page_versions WHERE page_id = $1", page)).toBe(0);
      expect((await audits(db, "docs.page_content_replaced", page)).length).toBe(0);
    }),
  SLOW,
);
