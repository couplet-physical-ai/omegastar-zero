import { describe, expect, test } from "bun:test";

import { Actor, AppState, Config, MIGRATOR, newId, parseJson, runMigrations } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { Damage, type Json, UnknownElement, emptyRefs } from "../../lib/docmodel/index.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { Level } from "./caller.ts";
import * as grants from "./db/grants.ts";
import {
  type Damaged,
  type DamagedBlock,
  MAX_TARGET_CHARS,
  PLACEHOLDER_ID_PREFIX,
  damaged,
  headings,
  isPlaceholderUrl,
  linkRows,
  readDoc,
  refresh,
} from "./derive.ts";
import { storedDoc } from "./diff.ts";
import { spec as docsSpec } from "./index.ts";
import { rooms, stop } from "./live.ts";
import { personKey } from "./principals.ts";
import { Author } from "./room/index.ts";
import type { DocRoom } from "./room/store.ts";

function block(id: string, kind: string, reason: string): DamagedBlock {
  return { block_id: id, handle: id, kind, reason };
}

// A stored page holding one heading whose `level` is the JSON text `level`, read back as the database gives it.
function headingPage(level: string): Json {
  return parseJson(
    `{"type":"doc","content":[{"type":"heading","attrs":{"level":${level},"blockId":"blk-head"},` +
      `"content":[{"type":"text","text":"Plan"}]}]}`,
  ) as Json;
}

describe("derive", () => {
  test("link rows skip placeholders and overlong targets", () => {
    const page = newId();
    const long = `https://example.org/${"a".repeat(MAX_TARGET_CHARS)}`;
    const edge = `https://example.org/${"b".repeat(MAX_TARGET_CHARS - 24)}`;
    const refs = {
      ...emptyRefs(),
      pageIds: [page, `${PLACEHOLDER_ID_PREFIX}000000000001`, "not-a-uuid"],
      links: [
        "https://example.org/x",
        "https://unresolved.invalid/p",
        "https://a.unresolved.invalid/p",
        long,
        edge,
      ],
      entities: ["ticket:7"],
    };
    expect(`url:${edge}`.length).toBe(MAX_TARGET_CHARS);
    expect(linkRows(refs)).toEqual([
      [`page:${page}`, "page", page],
      ["url:https://example.org/x", "url", null],
      [`url:${edge}`, "url", null],
      ["entity:ticket:7", "entity", null],
    ]);
    expect(isPlaceholderUrl("https://UNRESOLVED.invalid/x")).toBe(true);
    expect(isPlaceholderUrl("https://example.org/unresolved.invalid")).toBe(false);
    expect(isPlaceholderUrl("not a url")).toBe(false);
  });

  test("damage lists unreadable then lossy then unknown elements", () => {
    const d = new Damage();
    d.unreadable = new Map([["b1", "missing attr"]]);
    d.lossy = new Map([["b2", "dropped atom"]]);
    d.unknown = [new UnknownElement("chart", undefined, [3], "b0", "chart@3")];
    d.elements = 4;
    const want: Damaged = {
      blocks: [
        block("b1", "unreadable", "missing attr"),
        block("b2", "lossy", "dropped atom"),
        {
          block_id: null,
          handle: "chart@3",
          kind: "unknown",
          reason: "unknown `chart` element",
          tag: "chart",
          in_block: "b0",
        },
      ],
      elements: 4,
    };
    expect(damaged(d)).toStrictEqual(want);
    expect(damaged(Damage.default())).toStrictEqual({ blocks: [], elements: 0 });
  });

  // serde: `block_id` is a plain Option (null), `tag` and `in_block` are skipped when None.
  test("damage and headings serialize as serde writes them", () => {
    const d = new Damage();
    d.lossy = new Map([["b2", "dropped atom"]]);
    d.unknown = [
      new UnknownElement("chart", undefined, [3], undefined, "chart@3"),
      new UnknownElement("map", "blk-map", [4], "b0", "blk-map"),
    ];
    d.elements = 3;
    expect(JSON.stringify(damaged(d))).toBe(
      '{"blocks":[{"block_id":"b2","handle":"b2","kind":"lossy","reason":"dropped atom"},' +
        '{"block_id":null,"handle":"chart@3","kind":"unknown","reason":"unknown `chart` element","tag":"chart"},' +
        '{"block_id":"blk-map","handle":"blk-map","kind":"unknown","reason":"unknown `map` element","tag":"map",' +
        '"in_block":"b0"}],"elements":3}',
    );
    const doc = storedDoc({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2, blockId: "blk-head" }, content: [{ type: "text", text: "Plan" }] },
      ],
    });
    expect(JSON.stringify(headings(doc))).toBe('[{"block_id":"blk-head","level":2,"text":"Plan"}]');
  });

  // A content_json read back from the database carries `2.0` as a float (core F64). Rust's outline reads the level
  // with `as_u64`, which a float fails: such a heading is level 1, while an integer `2` stays 2.
  test("a stored float heading level reads as Rust reads it", () => {
    expect(headings(storedDoc(headingPage("2.0")))).toEqual([{ block_id: "blk-head", level: 1, text: "Plan" }]);
    expect(headings(storedDoc(headingPage("2")))).toEqual([{ block_id: "blk-head", level: 2, text: "Plan" }]);
    expect(headings(storedDoc(headingPage("1.0")))).toEqual([{ block_id: "blk-head", level: 1, text: "Plan" }]);
  });
});

// On PostgreSQL (OMZ_TEST_DATABASE_URL; returns early when unset): a caller gone (axum dropped its future) ends
// its own waits; the derive task it spawned goes on, as Rust's `tokio::spawn`.

const ADA = "018f0000-0000-7000-8000-000000000a0a";

async function withPage(body: (state: AppState, page: string) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) {
    return;
  }
  const specs = [identitySpec(), peopleSpec(), docsSpec()];
  const state = new AppState(Config.default(), specs, () => Promise.resolve(Actor.anonymous()));
  try {
    const db = await temp.connect();
    await runMigrations(db.sql, [MIGRATOR, ...specs.flatMap((m) => (m.migrations === null ? [] : [m.migrations]))]);
    await db.sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, 'ada@example.org', 'Ada')", [ADA]);
    const acl = await grants.newAcl(db.sql, [[personKey(ADA), Level.Edit]], null);
    const [space] = await db.sql.unsafe<{ id: string }[]>(
      "INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('DRV', 'derive', 'team', $1) RETURNING id",
      [acl],
    );
    const [page] = await db.sql.unsafe<{ id: string }[]>(
      "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) VALUES ($1, 'a', $2, 'Derive') RETURNING id",
      [space!.id, acl],
    );
    await state.attachDb(db);
    state.setMembership(() => Promise.resolve({ email: "", groups: [] }));
    await body(state, page!.id);
  } finally {
    await stop(state);
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

/** The room's lock, as a test holds it. */
function lockOf(r: DocRoom): { write(): Promise<{ release(): void }>; queue: unknown[] } {
  return (r as unknown as { doc: { write(): Promise<{ release(): void }>; queue: unknown[] } }).doc;
}

async function until(f: () => boolean, ms = 10_000): Promise<void> {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() > end) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}

describe("derive on PostgreSQL", () => {
  test("a caller gone ends its read and its wait for the derive; the derive task still commits and nothing is left", async () => {
    await withPage(async (state, page) => {
      const r = rooms(state).get(page);
      await r.read();
      const lock = lockOf(r);
      const w = await lock.write();
      const logs: string[] = [];
      const real = process.stderr.write;
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(String(chunk));
        return (real as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
      }) as typeof process.stderr.write;
      try {
        // a content route's read (`readDoc` with the request's signal) waits on the locked room
        const reader = new AbortController();
        const read = readDoc(r, reader.signal);
        read.catch(() => {});
        await until(() => lock.queue.length === 1);
        reader.abort(new DOMException("the client went away", "AbortError"));
        await expect(read).rejects.toThrow("the client went away");
        expect(lock.queue.length).toBe(0);

        // a write's derive: the caller stops waiting, the spawned task waits on for the room
        const writer = new AbortController();
        const derived = refresh(r, Author.default(), writer.signal);
        derived.catch(() => {});
        await until(() => lock.queue.length === 1);
        writer.abort(new DOMException("the client went away", "AbortError"));
        await expect(derived).rejects.toThrow("the client went away");
        expect(lock.queue.length).toBe(1);
        expect(await r.store().derive().waitIdle(20)).toBe(false);
      } finally {
        w.release();
      }
      try {
        expect(await r.store().derive().waitIdle(10_000)).toBe(true);
        const [row] = await state
          .db()
          .sql.unsafe<{ derived_seq: string }[]>("SELECT derived_seq FROM omz.docs_pages WHERE id = $1", [page]);
        // a never-derived page takes its floor from the sequence (`first_derive`), so even unchanged content moves it
        expect(Number(row!.derived_seq)).toBeGreaterThan(0);
        await until(() => !r.inUse());
        expect(lock.queue.length).toBe(0);
      } finally {
        process.stderr.write = real;
      }
      expect(logs.filter((l) => l.includes("omz_docs::derive") || l.includes("request failed"))).toEqual([]);
    });
  }, 60_000);
});
