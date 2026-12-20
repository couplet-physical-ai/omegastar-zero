// A stop with the app open must not wait for the chat event long poll.
// Zulip holds GET /events for up to a minute, so the drain answers it at once.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import { Actor, AppState, Config, newId, settings, SocketAddr } from "../../core/index.ts";
import { moduleApp, TempDb } from "../../core/testing.ts";
import { Handle, serveOn } from "../../server/listen.ts";
import { spec } from "./index.ts";
import { storeAccount } from "./storage.ts";

/// A Zulip that takes every request and never answers, as its event queue with nothing new.
async function silentZulip() {
  const sockets = new Set<net.Socket>();
  let seen = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", () => (seen += 1));
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const close = (): void => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return { port, seen: () => seen, close };
}

/// `work`, or `late` once `ms` has passed.
function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  return Promise.race([work, Bun.sleep(ms).then(() => late)]);
}

describe("chat at the server's drain", () => {
  test("the drain answers an open GET /events long poll at once and the listener ends within a second", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const zulip = await silentZulip();
    const config = Config.default();
    config.zulip = { url: `http://127.0.0.1:${zulip.port}` };
    const person = newId();
    const actor = Actor.user({ id: person, email: "ada@example.com", roles: ["chat:read", "chat:write"] });
    const state = AppState.new(config, [spec()], () => Promise.resolve(actor));
    const handle = new Handle();
    try {
      await state.attachDb(await temp.connect());
      await settings.set(state.db().pool(), "chat.external_host", "chat.example.test:7444");
      await storeAccount(state, person, 27n, "ada@example.com", "zulip-key");
      const served = serveOn(SocketAddr.of("127.0.0.1", 0), moduleApp(state), { handle });
      const addr = await handle.listening();
      const poll = fetch(`http://127.0.0.1:${addr.port}/api/v1/chat/events?queue_id=q&last_event_id=-1`);
      while (zulip.seen() === 0) await Bun.sleep(10);
      const started = performance.now();
      // What serve does when the stop arrives.
      state.startDrain();
      handle.drain(10_000);
      const answer = await within(poll, 2_000, null);
      expect(answer?.status).toBe(503);
      expect(((await answer?.json()) as { error?: { code?: string } } | undefined)?.error?.code).toBe("chat_starting");
      expect(await within(served.then(() => true), 2_000, false)).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      handle.shutdown();
      state.http().close();
      await state.dbIfAttached()?.close(0);
      zulip.close();
      await temp.drop();
    }
  }, 30_000);
});
