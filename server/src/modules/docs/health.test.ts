import { describe, expect, test } from "bun:test";

import {
  AppState,
  Config,
  OmzError,
  PoolTimedOut,
  RowNotFound,
  setupAuthenticator,
} from "../../core/index.ts";

import { counters, type Health, health, notePoolTimeout } from "./health.ts";
import { spec } from "./index.ts";
import { join } from "./m3/events/streams.ts";
import { ANA, RW, TestDb, user } from "./m3/search/fixture.ts";

describe("health", () => {
  test("only a timed out acquire counts as a pool timeout", () => {
    const state = AppState.new(Config.default(), [spec()], setupAuthenticator);
    notePoolTimeout(state, OmzError.db(new PoolTimedOut()));
    notePoolTimeout(state, OmzError.db(new RowNotFound()));
    notePoolTimeout(state, OmzError.notReady());
    expect(counters(state).pool_timeouts).toBe(1);
  });

  test(
    "docs admins read the counters",
    async () => {
      const db = await TestDb.create();
      if (db === null) {
        return;
      }
      try {
        const started = counters(db.state).started_at;
        expect(Math.abs(Math.floor(Date.now() / 1000) - started)).toBeLessThan(60);
        counters(db.state).unaudited_writes += 2;
        counters(db.state).pending_completions += 3;
        counters(db.state).derive_failing_pages += 4;
        counters(db.state).pool_timeouts += 5;
        const joined = join(db.state, ANA, []);
        const expected: Health = {
          unaudited_writes: 2,
          pending_completions: 3,
          derive_failing_pages: 4,
          pool_timeouts: 5,
          event_streams: 1,
          process_started_at: started,
        };
        expect(health(db.state)).toEqual(expected);
        let [status, body] = await db.get(user(ANA, ["docs:admin"]), "/api/v1/docs/admin/health");
        expect(status).toBe(200);
        expect(body).toEqual(JSON.parse(JSON.stringify(expected)));
        [status, body] = await db.get(user(ANA, [...RW]), "/api/v1/docs/admin/health");
        expect([status, (body as { error?: { code?: string } } | null)?.error?.code]).toEqual([
          403,
          "docs_admin_required",
        ]);
        joined.drop();
        expect(health(db.state).event_streams).toBe(0);
      } finally {
        await db.close();
      }
    },
    120_000,
  );
});
