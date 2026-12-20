// A disconnected client cancels the Zulip request its handler started.
// Rust's axum dropped the handler future, which dropped reqwest's request.
// Hono continues handlers after disconnects, so each Zulip call uses the incoming request signal.
// The dropped future logged nothing either, so the abort is not reported as a chat that is still starting.

import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

import { Actor, Config, settings } from "../../core/index.ts";
import { reloadLevel } from "../../core/log.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { storeAccount } from "./storage.ts";

const savedFilter = process.env["RUST_LOG"];
beforeAll(() => {
  process.env["RUST_LOG"] = "info";
  reloadLevel();
});
afterAll(() => {
  if (savedFilter === undefined) delete process.env["RUST_LOG"];
  else process.env["RUST_LOG"] = savedFilter;
  reloadLevel();
});

/** What the server writes to stderr (its log) while `run` runs. */
async function logged(run: () => Promise<void>): Promise<string> {
  let text = "";
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return text;
}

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
        const log = await logged(async () => {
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
          const answered = await answer;
          // The client is gone: whatever the handler made of it, it is no `503 chat_starting` (no refusal, no timeout).
          if (answered instanceof Response) expect(answered.status).not.toBe(503);
        });
        // v0.2.5 dropped the handler: no `chat is not answering yet` (api.rs:166), no `request failed` (error.rs:257).
        expect(log).not.toContain("chat is not answering yet");
        expect(log).not.toContain("request failed");
      } finally {
        await state.dbIfAttached()?.close();
        await temp.drop();
        await zulip.server.stop(true);
      }
    },
    30_000,
  );
}

test(
  "a_zulip_that_refuses_the_connection_still_logs_chat_is_not_answering_yet",
  async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    // A port nothing listens on any more: the connection is refused (reqwest's `is_connect()`).
    const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null) });
    const port = gone.port;
    await gone.stop(true);
    const config = Config.default();
    config.zulip = { url: `http://127.0.0.1:${port}` };
    const person = Bun.randomUUIDv7();
    const actor = Actor.user({ id: person, email: "ada@example.com", roles: ["chat:read", "chat:write"] });
    const state = testState([spec()], { config, authenticator: fixedAuthenticator(actor) });
    try {
      await state.attachDb(await temp.connect());
      await settings.set(state.db().pool(), "chat.external_host", "chat.example.test");
      await storeAccount(state, person, 7n, "ada@example.com", "key");
      let response = new Response(null);
      const log = await logged(async () => {
        response = await moduleApp(state).request("/api/v1/chat/events?queue_id=q");
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("chat_starting");
      // api.rs:165-167: a refused connection is logged at info and answered with `chat_starting`.
      expect(log).toContain("chat is not answering yet");
    } finally {
      await state.dbIfAttached()?.close();
      await temp.drop();
    }
  },
);
