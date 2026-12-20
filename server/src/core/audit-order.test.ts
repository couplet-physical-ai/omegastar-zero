//! Reading the audit log in commit order.
//! Every test makes its own database beside `OMZ_TEST_DATABASE_URL`, and returns early when it is unset.
//! Transactions of this database that the test does not see (a pool's own) may make newer entries wait.
//! So `readUntil` reads again until the wanted entries are there.

import { describe, expect, test } from "bun:test";

import { Actor } from "./actor.ts";
import * as audit from "./audit.ts";
import type { AuditPosition } from "./audit.ts";
import { Db, type Tx } from "./db.ts";
import { newId } from "./ids.ts";
import { TempDb, testState } from "./testing.ts";

const ACTIONS = ["people.create"];
const ADMIN = Actor.user({ id: newId(), email: "ada@example.com", roles: ["admin"] });

/// Runs `body` on a migrated database of its own.
async function withDb(body: (db: Db) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const state = testState([]);
  try {
    await state.attachDb(await Db.connect(temp.url));
    await body(state.db());
  } finally {
    await state.dbIfAttached()?.close(0);
    await temp.drop();
  }
}

/// Records a `people.create` entry for `person` and answers its id.
function created(db: Db, person: string): Promise<string> {
  return audit.record(db.sql, ADMIN, "people.create", `person:${person}`, {});
}

/// Reads from `position` until `count` entries came back, for at most 30 seconds; the targets and the last position.
async function readUntil(db: Db, position: AuditPosition, count: number): Promise<[string[], AuditPosition]> {
  const deadline = Date.now() + 30_000;
  let read: audit.AuditEntry[] = [];
  for (;;) {
    read = await audit.readAfter(db.sql, position, ACTIONS, 100);
    if (read.length >= count || Date.now() > deadline) break;
    await Bun.sleep(50);
  }
  return [read.map((entry) => entry.target), read.at(-1)?.position ?? position];
}

/// A transaction held open until `commit` is called; `ready` resolves once `body` ran in it.
function held(db: Db, body: (tx: Tx) => Promise<void>): { ready: Promise<void>; commit: () => Promise<void> } {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const done = db.transaction(async (tx) => {
    await body(tx);
    started.resolve();
    await gate.promise;
  });
  return {
    ready: started.promise,
    commit: async () => {
      gate.resolve();
      await done;
    },
  };
}

describe("audit log in commit order", () => {
  test("an entry that commits after a newer one is still read", async () => {
    await withDb(async (db) => {
      const start = await audit.positionNow(db.sql);
      const slow = held(db, async (tx) => {
        await audit.record(tx, ADMIN, "people.create", "person:older", {});
      });
      await slow.ready;
      await created(db, "newer");
      // The newer entry waits while the older one's transaction is open.
      expect(await audit.readAfter(db.sql, start, ACTIONS, 100)).toEqual([]);
      await slow.commit();
      const [targets] = await readUntil(db, start, 2);
      expect(targets).toEqual(["person:older", "person:newer"]);
    });
  });

  test("a transaction that started first but recorded later is read too", async () => {
    await withDb(async (db) => {
      const start = await audit.positionNow(db.sql);
      // `first` takes its transaction id before `second`, then records after it, with a newer audit id.
      const took = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      const first = held(db, async (tx) => {
        await tx.unsafe("SELECT pg_current_xact_id()");
        took.resolve();
        await go.promise;
        await audit.record(tx, ADMIN, "people.create", "person:first", {});
      });
      await took.promise;
      const second = held(db, async (tx) => {
        await audit.record(tx, ADMIN, "people.create", "person:second", {});
      });
      await second.ready;
      go.resolve();
      await first.commit();
      const [early, position] = await readUntil(db, start, 1);
      expect(early).toEqual(["person:first"]);
      await second.commit();
      const [late] = await readUntil(db, position, 1);
      expect(late, "the older audit id that committed later is not skipped").toEqual(["person:second"]);
    });
  });

  test("an id made before its insert runs is read after a newer entry", async () => {
    await withDb(async (db) => {
      const start = await audit.positionNow(db.sql);
      const early = newId();
      await created(db, "newer");
      const [first, position] = await readUntil(db, start, 1);
      expect(first).toEqual(["person:newer"]);
      await db.sql.unsafe(
        "INSERT INTO omz.audit_log (id, actor_kind, action, target) VALUES ($1, 'system', 'people.create', 'person:early')",
        [early],
      );
      const [late] = await readUntil(db, position, 1);
      expect(late).toEqual(["person:early"]);
    });
  });

  test("the position of now leaves out what is visible and keeps what is still open", async () => {
    await withDb(async (db) => {
      await created(db, "before");
      const open = held(db, async (tx) => {
        await audit.record(tx, ADMIN, "people.create", "person:open", {});
      });
      await open.ready;
      const start = await audit.positionNow(db.sql);
      await open.commit();
      await created(db, "after");
      const [targets] = await readUntil(db, start, 2);
      expect(targets).toEqual(["person:open", "person:after"]);
    });
  });

  test("a transaction open in another database holds nothing back", async () => {
    const other = await TempDb.create();
    if (other === null) return;
    const elsewhere = await other.connect();
    try {
      await withDb(async (db) => {
        const start = await audit.positionNow(db.sql);
        const open = held(elsewhere, async (tx) => {
          await tx.unsafe("SELECT pg_current_xact_id()");
        });
        await open.ready;
        await created(db, "here");
        const [targets] = await readUntil(db, start, 1);
        expect(targets).toEqual(["person:here"]);
        expect(await audit.heldBack(db.sql)).toBeNull();
        await open.commit();
      });
    } finally {
      await elsewhere.close(0);
      await other.drop();
    }
  });

  test("the transaction that keeps entries waiting is named", async () => {
    await withDb(async (db) => {
      let pid = 0;
      let xact = "";
      const open = held(db, async (tx) => {
        const [row] = await tx.unsafe("SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS xact");
        pid = Number(row?.["pid"]);
        xact = String(row?.["xact"]);
      });
      await open.ready;
      expect(await audit.heldBack(db.sql), "nothing waits yet").toBeNull();
      await created(db, "waiting");
      const holder = await audit.heldBack(db.sql);
      expect([holder?.xact, holder?.pid, typeof holder?.seconds]).toEqual([xact, pid, "number"]);
      await open.commit();
      expect(await audit.heldBack(db.sql)).toBeNull();
    });
  });

  test("a reader that kept an id goes on from it", async () => {
    await withDb(async (db) => {
      // Entries written by v0.2.5 have no transaction (0) and keep their id order.
      const ids = [newId(), newId(), newId()];
      for (const [n, id] of ids.entries()) {
        await db.sql.unsafe(
          "INSERT INTO omz.audit_log (id, actor_kind, action, target, xact) VALUES ($1, 'system', 'people.create', $2, '0')",
          [id, `person:old${n}`],
        );
      }
      await created(db, "new");
      const [targets] = await readUntil(db, audit.legacyPosition(ids[0] ?? ""), 3);
      expect(targets).toEqual(["person:old1", "person:old2", "person:new"]);
    });
  });

  test("a reader that kept only the id of an entry written in commit order goes on right after it", async () => {
    await withDb(async (db) => {
      const first = await created(db, "first");
      const second = await created(db, "second");
      await created(db, "third");
      // From the id alone, as v0.2.5 keeps it: nothing before the entry comes again.
      const after = await audit.positionAfter(db.sql, second);
      expect(audit.positionEntry(after)).toBe(second);
      expect((await readUntil(db, after, 1))[0]).toEqual(["person:third"]);
      // legacyPosition places every entry that has a transaction after the id.
      expect((await readUntil(db, audit.legacyPosition(second), 3))[0]).toEqual([
        "person:first",
        "person:second",
        "person:third",
      ]);
      // The position a read gives names that entry; a position of now names none.
      const [, read] = await readUntil(db, audit.legacyPosition(first), 3);
      expect(audit.positionEntry(read)).not.toBeNull();
      expect(audit.positionEntry(await audit.positionNow(db.sql))).toBeNull();
      // An id that is not in the log goes on as legacyPosition does.
      const gone = newId();
      expect(await audit.positionAfter(db.sql, gone)).toBe(audit.legacyPosition(gone));
    });
  });

  test("entries restored from a cluster further ahead are renumbered and readers resume by id", async () => {
    await withDb(async (db) => {
      const restored = [newId(), newId()];
      for (const [n, id] of restored.entries()) {
        await db.sql.unsafe(
          "INSERT INTO omz.audit_log (id, actor_kind, action, target, xact) " +
            "VALUES ($1, 'system', 'people.create', $2, " +
            "((pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000000)::text)::xid8)",
          [id, `person:restored${n}`],
        );
      }
      // A position taken on the other cluster, right after the first restored entry.
      const at = restored[0] ?? "";
      const [row] = await db.sql.unsafe("SELECT xact::text AS xact FROM omz.audit_log WHERE id = $1", [at]);
      const old = JSON.stringify({ e: null, x: row?.["xact"], i: at, s: null, r: at }) as AuditPosition;
      expect(await audit.realign(db.sql)).toBe(true);
      expect(await audit.realign(db.sql), "a second start changes nothing").toBe(false);
      await created(db, "new");
      const [targets] = await readUntil(db, old, 2);
      expect(targets).toEqual(["person:restored1", "person:new"]);
    });
  });
});
