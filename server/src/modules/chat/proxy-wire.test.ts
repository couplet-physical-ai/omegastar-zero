// Compares upstream and caller bytes for the chat API proxy with the Rust proxy's behavior.
// The Rust reference uses axum, reqwest 0.13.5, and hyper 1.13.1.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import type { AppState } from "../../core/index.ts";
import { moduleApp } from "../../core/testing.ts";
import { spec } from "./index.ts";

/// A raw upstream: keeps each request (head and body) once the connection goes quiet and answers `reply`.
async function upstream(reply: string) {
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    let got = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      got += chunk.toString("latin1");
      clearTimeout(timer);
      timer = setTimeout(() => {
        seen.push(got);
        got = "";
        socket.write(reply);
      }, 150);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, close: () => server.close() };
}

const OK = "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n";
/** The Authorization header of one request seen upstream. */
const auth = (request: string | undefined) => /\r\nauthorization: ([^\r]*)\r\n/.exec(request ?? "")?.[1];
const basic = (email: string, key: string) => `Basic ${Buffer.from(`${email}:${key}`).toString("base64")}`;
const AUTH = "authorization: Basic YWRhQGV4YW1wbGUuY29tOnp1bGlwLWtleQ==\r\n";

type Run = (app: ReturnType<typeof moduleApp>, seen: string[], ua: string, state: AppState, person: string) => Promise<void>;

async function withChat(reply: string, run: Run) {
  const { TempDb } = await import("../../core/testing.ts");
  const { Actor, AppState, Config, newId, settings, USER_AGENT } = await import("../../core/index.ts");
  const { storeAccount } = await import("./storage.ts");
  const temp = await TempDb.create();
  if (temp === null) return;
  const mock = await upstream(reply);
  const config = Config.default();
  config.zulip = { url: `http://127.0.0.1:${mock.port}` };
  const person = newId();
  const actor = Actor.user({ id: person, email: "ada@example.com", roles: ["chat:read", "chat:write"] });
  const state = AppState.new(config, [spec()], () => Promise.resolve(actor));
  try {
    await state.attachDb(await temp.connect());
    await settings.set(state.db().pool(), "chat.external_host", "chat.example.test:7444");
    await storeAccount(state, person, 27n, "ada@example.com", "zulip-key");
    await run(moduleApp(state), mock.seen, USER_AGENT, state, person);
  } finally {
    state.http().close();
    await state.dbIfAttached()?.close(0);
    mock.close();
    await temp.drop();
  }
}

describe("chat proxy on the wire", () => {
  test("bodies are framed as node:http frames the streamed body, and methods go as given", async () => {
    await withChat(OK, async (app, seen, ua) => {
      const tail = `accept: */*\r\nuser-agent: ${ua}\r\n`;
      const host = "host: chat.example.test:7444\r\n";
      // No body: a POST still carries the (empty) stream; a GET or HEAD carries none.
      expect((await app.request("/api/v1/chat/x", { method: "POST", headers: { host: "browser.invalid", "x-z": "1" } })).status).toBe(200);
      expect((await app.request("/api/v1/chat/x?a=1")).status).toBe(200);
      expect((await app.request("/api/v1/chat/x", { method: "HEAD" })).status).toBe(200);
      // A body of known length goes with the caller's Content-Length.
      const sized = await app.request("/api/v1/chat/x", {
        method: "PUT",
        headers: { "content-type": "text/plain", "content-length": "3" },
        body: "abc",
      });
      expect(sized.status).toBe(200);
      // TRACE reaches Zulip, as hyper sent it.
      expect((await app.request("/api/v1/chat/x", { method: "TRACE" })).status).toBe(200);
      expect(seen).toEqual([
        // Documented difference (node:http): an empty streamed POST goes as `Content-Length: 0`; hyper sent it chunked (`0`).
        `POST /api/v1/x HTTP/1.1\r\n${host}x-z: 1\r\n${AUTH}${tail}Content-Length: 0\r\n\r\n`,
        `GET /api/v1/x?a=1 HTTP/1.1\r\n${host}${AUTH}${tail}\r\n`,
        `HEAD /api/v1/x HTTP/1.1\r\n${host}${AUTH}${tail}\r\n`,
        `PUT /api/v1/x HTTP/1.1\r\ncontent-length: 3\r\ncontent-type: text/plain\r\n${host}${AUTH}${tail}\r\nabc`,
        // Documented difference (node:http): an empty streamed TRACE goes with no framing; hyper sent it chunked (`0`).
        `TRACE /api/v1/x HTTP/1.1\r\n${host}${AUTH}${tail}\r\n`,
      ]);
    });
  });

  test("chat.request sends any method token as given, TRACK and other extension methods included", async () => {
    const reply = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 35\r\n\r\n{"result":"success","msg":"","n":1}';
    await withChat(reply, async (app, seen, ua) => {
      for (const method of ["TRACK", "PROPFIND"]) {
        const response = await app.request("/api/v1/chat-request", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method, path: "/x", query: "?a=1" }),
        });
        expect(await response.text()).toBe('{"status":200,"body":{"msg":"","n":1,"result":"success"}}');
      }
      const head = `host: chat.example.test:7444\r\n${AUTH}accept: */*\r\nuser-agent: ${ua}\r\n\r\n`;
      expect(seen).toEqual([`TRACK /api/v1/x?a=1 HTTP/1.1\r\n${head}`, `PROPFIND /api/v1/x?a=1 HTTP/1.1\r\n${head}`]);
    });
  });

  // The server drops a GET body before the handler sees it.
  // Remove its Content-Length so Zulip does not wait for missing bytes.
  // Hyper passed the body on in the Rust implementation.
  test("a GET whose body the server dropped goes without its Content-Length", async () => {
    await withChat(OK, async (app, seen, ua) => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => app.fetch(request) });
      try {
        const answer = await new Promise<string>((resolve) => {
          const socket = net.connect(server.port ?? 0, "127.0.0.1", () =>
            socket.write("GET /api/v1/chat/x HTTP/1.1\r\nhost: h\r\ncontent-length: 3\r\nconnection: close\r\n\r\nabc"),
          );
          let got = "";
          socket.on("data", (chunk) => (got += chunk.toString("latin1")));
          socket.on("close", () => resolve(got));
        });
        expect(answer.startsWith("HTTP/1.1 200")).toBe(true);
        const host = "host: chat.example.test:7444\r\n";
        expect(seen).toEqual([`GET /api/v1/x HTTP/1.1\r\n${host}${AUTH}accept: */*\r\nuser-agent: ${ua}\r\n\r\n`]);
      } finally {
        await server.stop(true);
      }
    });
  });

  test("a body-less GET answered with a 307 is returned, as reqwest could not send the stream again", async () => {
    await withChat("HTTP/1.1 307 Temporary Redirect\r\nlocation: /api/v1/y\r\ncontent-length: 0\r\n\r\n", async (app, seen) => {
      const hop = await app.request("/api/v1/chat/x");
      expect(hop.status).toBe(307);
      expect(hop.headers.get("location")).toBe("/api/v1/y");
      expect(seen).toHaveLength(1);
    });
  });

  test("every upstream header comes back; Set-Cookie values stay separate", async () => {
    const reply =
      "HTTP/1.1 200 OK\r\nx-a: 1\r\nset-cookie: a=1\r\nX-A: 2\r\nset-cookie: b=2\r\nconnection: keep-alive\r\n" +
      "content-type: application/json\r\ncontent-length: 2\r\n\r\n{}";
    await withChat(reply, async (app) => {
      const response = await app.request("/api/v1/chat/x");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("{}");
      expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      // hyper wrote `x-a: 1` and `x-a: 2` as two lines; a fetch `Headers` holds them joined.
      expect(response.headers.get("x-a")).toBe("1, 2");
      expect(response.headers.has("connection")).toBe(false);
      expect(response.headers.get("content-type")).toBe("application/json");
    });
  });

  test("proxied calls read the account once; a new key or a deactivation takes effect at once", async () => {
    const success = '{"result":"success","msg":""}';
    const reply = `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${success.length}\r\n\r\n${success}`;
    await withChat(reply, async (app, seen, _ua, state, person) => {
      const { storeAccount, storeOwner } = await import("./storage.ts");
      const { deactivate } = await import("./accounts.ts");
      expect((await app.request("/api/v1/chat/x")).status).toBe(200);
      expect(auth(seen.at(-1))).toBe(basic("ada@example.com", "zulip-key"));
      // A change behind the module's back stays unseen: the second call does not read the account again.
      await state.db().pool().unsafe("UPDATE omz.chat_accounts SET delivery_email = 'eve@example.com'");
      expect((await app.request("/api/v1/chat/x", { method: "POST" })).status).toBe(200);
      expect((await app.request("/chat/user_avatars/1/a.png")).status).toBe(200);
      expect(seen.slice(1).map(auth)).toEqual([basic("ada@example.com", "zulip-key"), basic("ada@example.com", "zulip-key")]);
      // Provisioning stores the account: the next call uses the new key.
      await storeAccount(state, person, 27n, "ada@example.com", "new-key");
      expect((await app.request("/api/v1/chat/x")).status).toBe(200);
      expect(auth(seen.at(-1))).toBe(basic("ada@example.com", "new-key"));
      // Deactivating removes it: the next call answers that there is no chat account, without reaching Zulip.
      await storeOwner(state, "owner@example.com", "owner-key");
      await deactivate(state, { id: person, email: "ada@example.com", name: "Ada" });
      expect(seen.at(-1)).toStartWith("DELETE /api/v1/users/27 HTTP/1.1\r\n");
      const calls = seen.length;
      const gone = await app.request("/api/v1/chat/x");
      expect(gone.status).toBe(404);
      expect(((await gone.json()) as { error: { code: string } }).error.code).toBe("not_found");
      expect(seen).toHaveLength(calls);
    });
  });
});
