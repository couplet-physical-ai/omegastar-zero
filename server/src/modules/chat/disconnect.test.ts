// A disconnected client cancels the Zulip request its handler started.
// Rust's axum dropped the handler future, which dropped reqwest's request.
// Hono continues handlers after disconnects, so each Zulip call uses the incoming request signal.

import { expect, test } from "bun:test";

import { Actor, Config, settings } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { storeAccount } from "./storage.ts";

/** A Zulip that never answers: it records each request and whether its connection was dropped. */
function hangingZulip(): { server: ReturnType<typeof Bun.serve>; arrived: Promise<void>; dropped: Promise<void> } {
  const arrived = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(request) {
      arrived.resolve();
      request.signal.addEventListener("abort", () => dropped.resolve(), { once: true });
      return new Promise<Response>(() => {});
    },
  });
  return { server, arrived: arrived.promise, dropped: dropped.promise };
}

for (const [name, method, path, body] of [
  ["chat_messages", "POST", "/api/v1/chat-messages", '{"narrow":"[]","anchor":"newest","num":5}'],
  ["the_api_proxy_long_poll", "GET", "/api/v1/chat/events?queue_id=q", null],
] as const) {
  test(
    `a_client_that_goes_away_cancels_${name}`,
    async () => {
      const temp = await TempDb.create();
      if (temp === null) return;
      const zulip = hangingZulip();
      const config = Config.default();
      config.zulip = { url: `http://127.0.0.1:${zulip.server.port}` };
      const person = Bun.randomUUIDv7();
      const actor = Actor.user({ id: person, email: "ada@example.com", roles: ["chat:read", "chat:write"] });
      const state = testState([spec()], { config, authenticator: fixedAuthenticator(actor) });
      try {
        await state.attachDb(await temp.connect());
        await settings.set(state.db().pool(), "chat.external_host", "chat.example.test");
        await storeAccount(state, person, 7n, "ada@example.com", "key");
        const client = new AbortController();
        const answer = Promise.resolve(
          moduleApp(state).request(
            new Request(`http://localhost${path}`, {
              method,
              headers: body === null ? {} : { "content-type": "application/json" },
              body,
              signal: client.signal,
            }),
          ),
        ).catch((error: unknown) => error);
        await zulip.arrived;
        const started = performance.now();
        client.abort();
        await zulip.dropped;
        // Well before the chat timeouts (30 s for typed calls, 90 s for the long poll).
        expect(performance.now() - started).toBeLessThan(5000);
        await answer;
      } finally {
        await state.dbIfAttached()?.close();
        await temp.drop();
        await zulip.server.stop(true);
      }
    },
    30_000,
  );
}
