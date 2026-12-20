import { describe, expect, test } from "bun:test";

import { Bridge, headerValue, messages, readLines, serve, statusText } from "./bridge.ts";
import { chain } from "./errors.ts";

async function* chunks(...parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    yield typeof part === "string" ? new TextEncoder().encode(part) : part;
  }
}

async function collect(input: AsyncIterable<Uint8Array>): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of readLines(input)) {
    lines.push(line);
  }
  return lines;
}

describe("bridge", () => {
  test("reads json bodies and event streams", () => {
    const cases: [string, unknown[]][] = [
      ['{"id":1}', [{ id: 1 }]],
      ['[{"id":1},{"id":2}]', [{ id: 1 }, { id: 2 }]],
      ['event: message\ndata: {"method":"n"}\n\ndata: {"id":3}\n\n', [{ method: "n" }, { id: 3 }]],
      ["", []],
      // Beyond the Rust tests: CRLF event streams.
      ['data: {"id":4}\r\n\r\ndata:{"id":5}\r\n', [{ id: 4 }, { id: 5 }]],
    ];
    for (const [text, expected] of cases) {
      expect([text, messages(text)]).toEqual([text, expected]);
    }
  });

  // Beyond the Rust tests.
  test("stdin splits into lines like tokio", async () => {
    expect(await collect(chunks('{"a":', '1}\r\n\n{"b":2}', "\nlast"))).toEqual(['{"a":1}', "", '{"b":2}', "last"]);
    expect(await collect(chunks("one\n"))).toEqual(["one"]);
    expect(await collect(chunks(""))).toEqual([]);
    const bad = collect(chunks("ok\n", new Uint8Array([0xff, 0x0a])));
    await expect(bad).rejects.toThrow();
  });

  test("statuses and header values read as Node names them and as the http crate checks them", () => {
    expect(statusText(404)).toBe("404 Not Found");
    expect(statusText(203)).toBe("203 Non-Authoritative Information");
    expect(statusText(599)).toBe("599 <unknown status code>");
    expect(headerValue("2025-06-18")).toBe("2025-06-18");
    expect(headerValue("a\u007fb")).toBeUndefined();
    expect(headerValue("a\nb")).toBeUndefined();
  });

  test("serve answers parse errors itself and forwards the rest", async () => {
    const forwarded: unknown[] = [];
    const bridge = {
      async forward(message: unknown): Promise<unknown[]> {
        forwarded.push(message);
        return [{ jsonrpc: "2.0", id: 1, result: {} }];
      },
    };
    let out = "";
    await serve(
      bridge,
      chunks('  \n{nope\n{"jsonrpc":"2.0","id":null,"error":{"code":1}}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n'),
      async (text) => {
        out += text;
      },
    );
    expect(forwarded).toEqual([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    // The parse error's message is the parser's own wording: masked, the frames are checked byte for byte.
    expect(out.replace(/"message":"(?:[^"\\]|\\.)*"/, '"message":"…"')).toBe(
      '{"error":{"code":-32700,"message":"…"},"id":null,"jsonrpc":"2.0"}\n' +
        '{"error":{"code":1},"id":null,"jsonrpc":"2.0"}\n' +
        '{"id":1,"jsonrpc":"2.0","result":{}}\n',
    );
    const failing = serve(bridge, chunks(new Uint8Array([0xfe, 0x0a])), async () => {});
    const failure = await failing.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(chain(failure)).toStartWith("reading stdin: ");
  });

  test("forwards to /mcp with the session and protocol it was given", async () => {
    const seen: Record<string, string | null>[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const body = await request.text();
        seen.push({
          path: new URL(request.url).pathname,
          type: request.headers.get("content-type"),
          accept: request.headers.get("accept"),
          session: request.headers.get("mcp-session-id"),
          protocol: request.headers.get("mcp-protocol-version"),
          body,
        });
        if (body.includes('"fail"')) {
          return new Response("nope", { status: 404 });
        }
        if (body.includes("initialize")) {
          return Response.json(
            { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": "s1" } },
          );
        }
        return new Response('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}/`;
      const bridge = new Bridge({ url: base });
      expect(bridge.url).toBe(`http://127.0.0.1:${server.port}/mcp`);
      expect(await bridge.forward({ jsonrpc: "2.0", id: 1, method: "initialize" })).toEqual([
        { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } },
      ]);
      expect(await bridge.forward({ jsonrpc: "2.0", id: 2, method: "tools/list" })).toEqual([
        { jsonrpc: "2.0", id: 2, result: {} },
      ]);
      expect(seen[0]).toEqual({
        path: "/mcp",
        type: "application/json",
        accept: "application/json, text/event-stream",
        session: null,
        protocol: null,
        body: '{"id":1,"jsonrpc":"2.0","method":"initialize"}',
      });
      expect([seen[1]?.session, seen[1]?.protocol]).toEqual(["s1", "2025-06-18"]);
      expect(await bridge.forward({ jsonrpc: "2.0", id: 3, method: "fail" })).toEqual([
        {
          jsonrpc: "2.0",
          id: 3,
          error: { code: -32603, message: `${bridge.url} answered 404 Not Found: nope` },
        },
      ]);
      expect(await bridge.forward({ jsonrpc: "2.0", method: "fail" })).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });
});
