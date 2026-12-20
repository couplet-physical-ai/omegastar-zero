// Holds the web app up for a browser run, by hand; it checks nothing, so it is a script, not a test.
// It starts a task engine (Kaneo) on K3s as `tasks_live.test.ts` does, under the name `OMZ_TEST_TASKS_NAME` + `-ui`
// on `OMZ_TEST_TASKS_PORT` + 1, and serves `app/dist` beside it on `OMZ_TEST_TASKS_UI_PORT`.
// The cookie `omz_session=member` signs in the member, and `omz_session=admin` the admin. The server has no
// Keycloak, so the people picker and author names do not resolve there.
// It stops when the file `OMZ_TEST_TASKS_UI_STOP` appears, or after an hour, then removes the engine and both
// databases.
//
// Usage, as root on a K3s node, from `server/`, after `cd app && bunx vite build`:
//
//   OMZ_TEST_DATABASE_URL=… OMZ_TEST_TASKS_DAEMON_ADDRESS=… OMZ_TEST_TASKS_UI_PORT=18150 \
//     OMZ_TEST_TASKS_UI_STOP=/path/to/stop bun src/cli/tests/hold_web_app.ts
//
// The other settings and what the two addresses mean: see `tasks_live.test.ts`.

import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { Listener, sleep } from "./support-modules/harness.ts";
import { parsePort, serve, type Story, withEngine } from "./tasks_live_engine.ts";

/// Serves the web app beside `engine` until the stop file appears.
async function hold(engine: Story): Promise<void> {
  const portText = process.env.OMZ_TEST_TASKS_UI_PORT ?? "";
  const listener = Listener.bind("0.0.0.0", parsePort(portText));
  const web = resolve(import.meta.dir, "../../../../app/dist");
  const [_state, live] = await serve(engine, listener, web);
  try {
    const stop = process.env.OMZ_TEST_TASKS_UI_STOP ?? "/nonexistent";
    process.stderr.write(`the web app is up at ${live.url}\n`);
    for (let second = 0; second < 3600; second += 1) {
      if (existsSync(stop)) {
        break;
      }
      await sleep(1_000);
    }
    await live.pool.end();
  } finally {
    await listener.stop();
    rmSync(live.home, { recursive: true, force: true });
  }
}

for (const name of ["OMZ_TEST_DATABASE_URL", "OMZ_TEST_TASKS_DAEMON_ADDRESS", "OMZ_TEST_TASKS_UI_PORT"]) {
  if (process.env[name] === undefined) {
    throw new Error(`usage: set ${name} and run bun src/cli/tests/hold_web_app.ts (see its header)`);
  }
}
await withEngine(1, hold);
