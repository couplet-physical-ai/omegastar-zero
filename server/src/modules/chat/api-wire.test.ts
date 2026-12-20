// Compares the chat requests' wire bytes with reqwest 0.13.5 and hyper 1.13.1.
// The Rust bytes came from a probe built with this repository's Cargo.lock.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import { type AppState, F64, HttpClient, MultipartForm, MultipartPart } from "../../core/index.ts";
import { type HeaderMap, insertHeader, proxyHeaders, RequestBuilder } from "./api.ts";

/// A raw server: keeps what each connection sent until it went quiet, then answers 200 with no body.
async function capture() {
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
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
      }, 150);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, close: () => server.close() };
}

const AUTH = "Basic cGVyc29uQGV4YW1wbGUudGVzdDp6dWxpcC1rZXk=";

function chatHeaders(): HeaderMap {
  const account = { zulipUserId: 27n, deliveryEmail: "person@example.test", apiKey: "zulip-key" };
  return proxyHeaders(new Headers(), "chat.example.test:7444", account);
}

function chunks(...parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
}

async function run(builder: RequestBuilder): Promise<void> {
  const response = await builder.send();
  expect(response.status).toBe(200);
  await response.arrayBuffer();
}

describe("chat requests on the wire", () => {
  test("form, json, query, streamed and multipart requests carry reqwest's bytes", async () => {
    const server = await capture();
    const client = new HttpClient({ userAgent: "omegastar-zero/0.2.5", connectTimeoutMs: 10_000, timeoutMs: 60_000 });
    const state = { http: () => client } as unknown as AppState;
    const at = (path: string): URL => new URL(`http://127.0.0.1:${server.port}${path}`);
    const build = (method: string, path: string, headers: HeaderMap = chatHeaders()): RequestBuilder =>
      new RequestBuilder(state, method, at(path), headers, undefined);
    try {
      await run(
        build("POST", "/api/v1/messages").form([
          ["content", "hi there & more"],
          ["to", "[27]"],
          ["type", "direct"],
        ]),
      );
      await run(build("PATCH", "/api/v1/x").json({ b: [1, new F64(2)], a: "é" }));
      await run(
        build("GET", "/api/v1/messages").query([
          ["narrow", "[]"],
          ["anchor", "newest"],
          ["num_before", "5"],
          ["num_after", "0"],
        ]),
      );
      const proxied = new Headers([
        ["accept", "application/json"],
        ["host", "browser.invalid"],
        ["x-z", "1"],
      ]);
      const account = { zulipUserId: 1n, deliveryEmail: "x", apiKey: "" };
      const ordered = proxyHeaders(proxied, "chat.example.test", account);
      await run(build("POST", "/api/v1/x", ordered).stream(chunks("ab", "cde")));
      await run(build("DELETE", "/api/v1/x").stream(chunks()));
      const sized = chatHeaders();
      insertHeader(sized, "content-length", "3");
      await run(build("GET", "/api/v1/x", sized).stream(chunks("abc")));
      await run(build("GET", "/api/v1/x").stream(chunks("abc")));
      const avatar = MultipartPart.bytes(new Uint8Array([137, 80])).fileName("avatar.png").mimeStr("image/png");
      await run(build("POST", "/api/v1/users/me/avatar").multipart(new MultipartForm().part("file", avatar)));
      // The form's boundary is the runtime's (FormData).
      const boundary = /boundary=(\S+)\r\n/.exec(server.seen.at(-1) ?? "")?.[1] ?? "";
      const form = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="avatar.png"\r\nContent-Type: image/png\r\n\r\n\x89P\r\n--${boundary}--\r\n`;
      const host = "host: chat.example.test:7444\r\n";
      const auth = `authorization: ${AUTH}\r\n`;
      const tail = "accept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\n";
      expect(server.seen).toEqual([
        `POST /api/v1/messages HTTP/1.1\r\n${host}${auth}content-type: application/x-www-form-urlencoded\r\n${tail}content-length: 49\r\n\r\ncontent=hi+there+%26+more&to=%5B27%5D&type=direct`,
        `PATCH /api/v1/x HTTP/1.1\r\n${host}${auth}content-type: application/json\r\n${tail}content-length: 22\r\n\r\n{"a":"Ã©","b":[1,2.0]}`,
        `GET /api/v1/messages?narrow=%5B%5D&anchor=newest&num_before=5&num_after=0 HTTP/1.1\r\n${host}${auth}${tail}\r\n`,
        // Documented difference (node:http): node writes its own `Transfer-Encoding: chunked` (name case included);
        // hyper wrote `transfer-encoding: chunked`.
        "POST /api/v1/x HTTP/1.1\r\naccept: application/json\r\nhost: chat.example.test\r\nx-z: 1\r\nauthorization: Basic eDo=\r\nuser-agent: omegastar-zero/0.2.5\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n3\r\ncde\r\n0\r\n\r\n",
        // Documented difference (node:http): an empty streamed DELETE goes with no framing; hyper sent it chunked (`0`).
        `DELETE /api/v1/x HTTP/1.1\r\n${host}${auth}${tail}\r\n`,
        `GET /api/v1/x HTTP/1.1\r\n${host}${auth}content-length: 3\r\n${tail}\r\nabc`,
        `GET /api/v1/x HTTP/1.1\r\n${host}${auth}${tail}\r\n`,
        `POST /api/v1/users/me/avatar HTTP/1.1\r\n${host}${auth}content-type: multipart/form-data; boundary=${boundary}\r\ncontent-length: ${form.length}\r\n${tail}\r\n${form}`,
      ]);
    } finally {
      client.close();
      server.close();
    }
  });
});
