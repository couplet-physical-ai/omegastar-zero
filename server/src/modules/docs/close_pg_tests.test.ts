// Closing the pool lets the docs work still running end first (core's `Db.beforeClose`).
import { expect, test } from "bun:test";

import * as derive from "./derive.ts";
import * as live from "./live.ts";
import { ANA, RW, TestDb, person, user } from "./m3/search/fixture.ts";

/** Collects what the server logs (core's logger writes to stderr) until `restore()`. */
function captureLogs(): { lines: string[]; restore(): void } {
  const real = process.stderr.write;
  const lines: string[] = [];
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (real as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  return {
    lines,
    restore() {
      process.stderr.write = real;
    },
  };
}

test(
  "closing the pool waits for a running derive, and an update stored afterwards derives nothing",
  async () => {
    const db = await TestDb.create();
    if (db === null) {
      return;
    }
    let open = true;
    const logs = captureLogs();
    try {
      const eng = await db.space("ENG", [[person(ANA), 3]]);
      const page = await db.page(eng, "Plan", "");
      const res = await db.respond(
        user(ANA, RW),
        new Request(`http://localhost/api/v1/docs/pages/${page}/content`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ format: "markdown", content: "# Plan\n\nwords", base_rev: null }),
        }),
      );
      expect(res.status).toBe(200);
      const room = live.room(db.state, page);
      // A derive nobody waits for, as a stored update starts one: it is running when the pool closes.
      const running = derive.refresh(room, { person: null, api_key: null, via_agent: false });
      open = false;
      await db.close();
      await expect(running).resolves.toBeDefined();
      await room.store().onUpdate(room);
      expect(logs.lines.filter((l) => l.includes("omz_docs::derive"))).toEqual([]);
    } finally {
      logs.restore();
      if (open) {
        await db.close();
      }
    }
  },
);
