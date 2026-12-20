/**
 * Serves the docs routes on 127.0.0.1 for the editor's `app/src/modules/docs/data/transport.live.test.ts`.
 * Run it as `OMZ_LIVE_HARNESS=<file> bun server/src/modules/docs/room/tests/live_harness.ts`.
 * The file may also come as the first argument.
 * It needs `OMZ_TEST_DATABASE_URL` and makes a fresh database there, with one page that Ada may edit.
 * The file gets `DOCS_LIVE_ORIGIN`, `DOCS_LIVE_PAGE`, `DOCS_LIVE_SESSION` and `DOCS_LIVE_ALLOWED_ORIGIN` as shell
 * assignments.
 * Touch `<file>.stop` to end it; it gives up after five minutes.
 * On the way out it writes `content_rev=… update_rows=…` for the page to `<file>.result` and drops the database.
 */

import { existsSync, writeFileSync } from "node:fs";

import { websocket } from "../../../../core/index.ts";
import * as live from "../../live.ts";
import { ADA, DOMAIN, Kit, authenticated, count, issue, user } from "./kit.ts";

const out = process.argv[2] ?? process.env.OMZ_LIVE_HARNESS;
if (out === undefined || out === "") {
  throw new Error("usage: OMZ_LIVE_HARNESS=<file> bun live_harness.ts, or bun live_harness.ts <file>");
}
const kit = await Kit.create();
if (kit === null) {
  throw new Error("set OMZ_TEST_DATABASE_URL to a PostgreSQL server whose user may create databases");
}
try {
  const state = await kit.state();
  const app = authenticated(state);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => app.fetch(req, srv), websocket });
  const addr = `127.0.0.1:${server.port}`;
  const ada = issue(user(ADA));
  const stop = `${out}.stop`;
  writeFileSync(
    out,
    `DOCS_LIVE_ORIGIN=http://${addr}\nDOCS_LIVE_PAGE=${kit.page}\nDOCS_LIVE_SESSION=${ada}\nDOCS_LIVE_ALLOWED_ORIGIN=https://${DOMAIN}\n`,
  );
  for (let i = 0; i < 600; i++) {
    if (existsSync(stop)) break;
    await Bun.sleep(500);
  }
  const stored = (
    (await kit.pool.unsafe("SELECT content_rev FROM omz.docs_pages WHERE id = $1", [kit.page])) as unknown as {
      content_rev: number | bigint;
    }[]
  )[0]!.content_rev;
  await live.stop(state);
  await server.stop(true);
  let rows = 0;
  try {
    rows = await count(kit.pool, "SELECT count(*) FROM omz.docs_page_updates WHERE page_id = $1", [kit.page]);
  } catch {
    rows = 0;
  }
  writeFileSync(`${out}.result`, `content_rev=${stored} update_rows=${rows}\n`);
  await state.db().close(1);
} finally {
  await kit.close();
}
