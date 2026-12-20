import { describe, expect, test } from "bun:test";

import { type AppState, NIL_UUID, OmzError, type Sql, newId } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { Caught, SWEEP_BATCH, drain, stalePages, sweep } from "./catchup.ts";
import { newAcl } from "./db/grants.ts";
import { refresh } from "./derive.ts";
import { spec as docsSpec } from "./index.ts";
import { rooms } from "./live.ts";
import { Author } from "./room/index.ts";

/** Runs `body` on a migrated database of its own, dropped afterwards; nothing when no server is configured. */
async function withState(body: (state: AppState) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const state = testState([identitySpec(), peopleSpec(), docsSpec()]);
  try {
    await state.attachDb(await temp.connect());
    await body(state);
  } finally {
    await state
      .db()
      .close()
      .catch(() => undefined);
    await temp.drop();
  }
}

// Statements of this database waiting on a lock whose text holds `marker`.
async function lockWaits(sql: Sql, marker: string): Promise<number> {
  const rows = await sql.unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
    [marker],
  );
  return Number(rows[0]?.n ?? 0);
}

async function until(f: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await f()) return;
    await Bun.sleep(50);
  }
  throw new Error("condition not reached in 5 s");
}

// A page whose stored update (an empty Yjs update: its read is the empty document) is past its `derived_seq`.
async function behind(sql: Sql): Promise<string> {
  const acl = await newAcl(sql, [], null);
  const spaces = await sql.unsafe<{ id: string }[]>(
    "INSERT INTO omz.docs_spaces (key, name, kind, acl_id) VALUES ('CATCH', 'catch', 'team', $1) RETURNING id",
    [acl],
  );
  const pages = await sql.unsafe<{ id: string }[]>(
    "INSERT INTO omz.docs_pages (space_id, position, acl_id, title) VALUES ($1, 'a', $2, 'Behind') RETURNING id",
    [spaces[0]!.id, acl],
  );
  const page = pages[0]!.id;
  await sql.unsafe('INSERT INTO omz.docs_page_updates (page_id, "update") VALUES ($1, $2)', [page, new Uint8Array([0, 0])]);
  return page;
}

describe("catchup", () => {
  // Rust drops the boot sweep's future when the hub stops (`select!` on stopping): its running statement goes
  // with it and nothing further starts.
  test("a dropped sweep cancels its running statement", async () => {
    await withState(async (state) => {
      const sql = state.db().sql;
      expect(await sweep(state)).toEqual(Caught.default());
      expect(await stalePages(sql, "00000000-0000-0000-0000-000000000000", 10)).toEqual([]);
      const gone = AbortSignal.abort();
      expect(await sweep(state, gone).then(() => null, (e: unknown) => e)).toBe(gone.reason);
      const held = await sql.reserve();
      try {
        await held.unsafe("BEGIN");
        await held.unsafe("LOCK TABLE omz.docs_pages IN ACCESS EXCLUSIVE MODE");
        const stop = new AbortController();
        const sweeping = sweep(state, stop.signal).then(
          () => null,
          (e: unknown) => e,
        );
        await until(async () => (await lockWaits(sql, "docs_page_updates")) === 1);
        const asked = performance.now();
        stop.abort();
        expect(await sweeping).toBe(stop.signal.reason);
        expect(performance.now() - asked).toBeLessThan(1000);
        await until(async () => (await lockWaits(sql, "docs_page_updates")) === 0);
        await held.unsafe("ROLLBACK");
      } finally {
        held.release();
      }
      expect(await sweep(state)).toEqual(Caught.default());
    });
  }, 30_000);

  // A page has a stored update past its `derived_seq`. The update is an empty Yjs update, so the read is the empty
  // document. The sweep derives it through the whole refresh path. The next sweep finds nothing.
  test("a sweep derives a page left behind", async () => {
    await withState(async (state) => {
      const sql = state.db().sql;
      const page = await behind(sql);
      expect(await stalePages(sql, NIL_UUID, SWEEP_BATCH)).toEqual([page]);
      expect(await sweep(state)).toEqual({ ...Caught.default(), derived: 1 });
      const rows = await sql.unsafe<{ content_rev: number; derived_seq: number; content_text: string }[]>(
        "SELECT content_rev, derived_seq, content_text FROM omz.docs_pages WHERE id = $1",
        [page],
      );
      expect(Number(rows[0]!.content_rev)).toBeGreaterThan(0);
      expect(Number(rows[0]!.derived_seq)).toBeGreaterThan(0);
      expect(rows[0]!.content_text).toBe("");
      expect(await stalePages(sql, NIL_UUID, SWEEP_BATCH)).toEqual([]);
      expect(await sweep(state)).toEqual(Caught.default());
      const derives = rooms(state).get(page).store().derive();
      expect(derives.load()[1]).toBe(1);
      expect(await derives.waitIdle(1000)).toBe(true);
      rooms(state).closeAll();
    });
  }, 30_000);

  test("a drain with nothing stale derives nothing", async () => {
    await withState(async (state) => {
      expect(await drain(state, 0)).toEqual(Caught.default());
      // a loaded room whose page has no row: the stale query (a uuid[] bind) finds nothing to derive
      const loaded = rooms(state).get(newId());
      expect(rooms(state).all()).toContain(loaded);
      expect(await drain(state, 0)).toEqual(Caught.default());
      rooms(state).closeAll();
    });
  }, 30_000);
});

describe("derive refresh waits", () => {
  // Inside a held refresh stripe, taking one again (a refresh) errs at once instead of hanging.
  test("a refresh under the refresh lock errs at once", async () => {
    await withState(async (state) => {
      const page = await behind(state.db().sql);
      const room = rooms(state).get(page);
      const inside = await room.store().withRefreshLock(page, async () =>
        refresh(room, Author.default()).then(
          () => null,
          (e: unknown) => e,
        ),
      );
      expect(inside).toBeInstanceOf(OmzError);
      expect((inside as OmzError).body().error.message).toContain("refresh while holding refresh_lock");
      rooms(state).closeAll();
    });
  }, 30_000);

  // A caller gone (`signal`) stops waiting for its derive, as a dropped future dropped the JoinHandle: the derive
  // task runs on and commits once its stripe frees.
  test("a caller gone stops waiting and the derive goes on", async () => {
    await withState(async (state) => {
      const sql = state.db().sql;
      const page = await behind(sql);
      const room = rooms(state).get(page);
      const gone = AbortSignal.abort();
      expect(await refresh(room, Author.default(), gone).then(() => null, (e: unknown) => e)).toBe(gone.reason);
      expect(await room.store().derive().waitIdle(10)).toBe(true); // nothing started
      const gate = Promise.withResolvers<void>();
      const stripe = room.store().withRefreshLock(page, () => gate.promise);
      const caller = new AbortController();
      const waiting = refresh(room, Author.default(), caller.signal).then(
        () => null,
        (e: unknown) => e,
      );
      await Bun.sleep(100);
      caller.abort();
      expect(await waiting).toBe(caller.signal.reason);
      expect(await room.store().derive().waitIdle(50)).toBe(false); // the task still waits for the stripe
      gate.resolve();
      await stripe;
      expect(await room.store().derive().waitIdle(5000)).toBe(true);
      const rows = await sql.unsafe<{ content_rev: number }[]>(
        "SELECT content_rev FROM omz.docs_pages WHERE id = $1",
        [page],
      );
      expect(Number(rows[0]!.content_rev)).toBeGreaterThan(0);
      expect(await stalePages(sql, NIL_UUID, SWEEP_BATCH)).toEqual([]);
      rooms(state).closeAll();
    });
  }, 30_000);
});
