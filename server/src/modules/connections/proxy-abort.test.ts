// A client disconnect aborts the upstream call, matching a dropped axum handler future.
// The upstream connection closes without a retry, and the handler writes no later call log.
// Tests cover a plain proxy GET and a GET with a body sent through `proxy-call`.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import { Actor, type AppState, newId } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";

/// A raw TCP upstream that counts only sockets receiving a request.
/// `requests` signals arrival, and `closed` signals its close.
interface Upstream {
  port: number;
  requests: number;
  arrived: Promise<void>;
  closed: Promise<void>;
  stop: () => void;
}

function upstream(onRequest: (socket: net.Socket) => void): Promise<Upstream> {
  const sockets = new Set<net.Socket>();
  const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
  const { promise: closed, resolve: close } = Promise.withResolvers<void>();
  const state = { requests: 0 };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      state.requests += 1;
      socket.once("close", () => close());
      arrive();
      onRequest(socket);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as net.AddressInfo).port,
        get requests() {
          return state.requests;
        },
        arrived,
        closed,
        stop: () => {
          server.close();
          for (const socket of sockets) socket.destroy();
        },
      }),
    ),
  );
}

/// `promise`, or a rejection after `ms`.
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

interface Harness {
  state: AppState;
  base: string;
  calls: () => Promise<number>;
  close: () => Promise<void>;
}

/// Serves the connections module over a real socket for client-disconnect testing.
/// Configures a `files` connection to `upstreamPort` and grants the actor write access.
async function harness(temp: TempDb, upstreamPort: number): Promise<Harness> {
  const person = newId();
  const actor = Actor.user({ id: person, email: "a@example.com", roles: [] });
  const state = testState([spec()], { authenticator: fixedAuthenticator(actor) });
  await state.attachDb(await temp.connect());
  const sql = state.db().sql;
  const connectionId = newId();
  await sql.unsafe(
    "INSERT INTO omz.connections (id, name, slug, base_url, auth_kind, created_by) VALUES ($1, 'Files', 'files', $2, 'none', $3)",
    [connectionId, `http://127.0.0.1:${upstreamPort}`, person],
  );
  await sql.unsafe(
    "INSERT INTO omz.connections_grants (id, connection_id, target_kind, target_id, level, created_by) " +
      "VALUES ($1, $2, 'person', $3, 'write', $3)",
    [newId(), connectionId, person],
  );
  const app = moduleApp(state);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => app.fetch(request) });
  return {
    state,
    base: `http://127.0.0.1:${server.port}/api/v1/connections/files`,
    calls: async () => {
      const rows = (await sql.unsafe("SELECT count(*)::int AS n FROM omz.connections_calls")) as unknown as { n: number }[];
      return rows[0]?.n ?? -1;
    },
    close: async () => {
      await server.stop(true);
      await state.db().close();
    },
  };
}

/// The two ways in: a plain GET on the proxy route, and a GET with a body through `proxy-call`.
const TRANSPORTS: { name: string; send: (base: string, signal: AbortSignal) => Promise<Response> }[] = [
  {
    name: "plain GET",
    send: (base, signal) => fetch(`${base}/proxy/v1/items`, { signal }),
  },
  {
    name: "GET with a body",
    send: (base, signal) =>
      fetch(`${base}/proxy-call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "GET", path: "/v1/items", query: null, body: "abc", content_type: "text/plain" }),
        signal,
      }),
  },
];

describe("proxy client disconnect", () => {
  for (const transport of TRANSPORTS) {
    test(`a disconnect before the answer closes the upstream request (${transport.name})`, async () => {
      const temp = await TempDb.create();
      if (temp === null) return;
      const silent = await upstream(() => {});
      const h = await harness(temp, silent.port);
      try {
        const client = new AbortController();
        const sent = transport.send(h.base, client.signal).catch((error: unknown) => error);
        await within(silent.arrived, 5_000, "the upstream request");
        client.abort();
        expect(await sent).toBeInstanceOf(Error);
        await within(silent.closed, 2_000, "the upstream connection closing");
        // Nothing the handler awaited afterwards ran: no retry, no call log.
        await Bun.sleep(300);
        expect(silent.requests).toBe(1);
        expect(await h.calls()).toBe(0);
      } finally {
        silent.stop();
        await h.close();
        await temp.drop();
      }
    }, 30_000);

    test(`a disconnect while the answer streams closes the upstream request (${transport.name})`, async () => {
      const temp = await TempDb.create();
      if (temp === null) return;
      const streaming = await upstream((socket) => {
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n");
      });
      const h = await harness(temp, streaming.port);
      try {
        const client = new AbortController();
        const response = await within(transport.send(h.base, client.signal), 5_000, "the proxied answer");
        expect(response.status).toBe(200);
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const first = await within(reader.read(), 5_000, "the first chunk");
        expect(new TextDecoder().decode(first.value)).toBe("hello");
        client.abort();
        await reader.cancel().catch(() => {});
        await within(streaming.closed, 2_000, "the upstream connection closing");
        // The upstream answered before the disconnect, so the call was logged, as Rust logged it before streaming.
        expect(streaming.requests).toBe(1);
        expect(await h.calls()).toBe(1);
      } finally {
        streaming.stop();
        await h.close();
        await temp.drop();
      }
    }, 30_000);
  }
});
