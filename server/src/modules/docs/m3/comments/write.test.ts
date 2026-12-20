import { describe, expect, test } from "bun:test";

import { Level } from "../../caller.ts";
import * as db from "../../db/index.ts";
import { ADA, BOB, Fixture, code, pageComment } from "../pg_tests_fixture.ts";
import * as comments from "./index.ts";
import { hold, locate } from "./write.ts";

/** Rolls the transaction back after `f` (Rust `tx.rollback()`). */
class Rollback extends Error {}

async function rolledBack(state: Fixture["state"], f: (tx: db.Tx) => Promise<void>): Promise<void> {
  try {
    await db.begin(state, async (tx) => {
      await f(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      throw error;
    }
  }
}

describe("comment writes", () => {
  test("the hold rereads the comment and the access inside the write", async () => {
    const fx = await Fixture.create();
    if (fx === null) {
      return;
    }
    try {
      const [ada, bob] = [await fx.caller(ADA), await fx.caller(BOB)];
      const made = await comments.create(fx.state, ada, fx.page, pageComment("held"));
      const at = await locate(fx.state, bob, made.id);
      await rolledBack(fx.state, async (tx) => {
        await hold(tx, bob, made.id, at, Level.Comment);
        expect(await code(hold(tx, bob, made.id, at, Level.Admin))).toBe("docs_level_required");
      });
      await comments.delete(fx.state, ada, made.id);
      await rolledBack(fx.state, async (tx) => {
        expect(await code(hold(tx, bob, made.id, at, Level.Comment))).toBe("not_found");
      });
    } finally {
      await fx.close();
    }
  });
});
