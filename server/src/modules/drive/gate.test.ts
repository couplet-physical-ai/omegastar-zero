// The Drive host passes a sync app's request to the engine. A sync app that leaves aborts the request's signal;
// the gate then answers nobody and logs nothing. An engine that refuses the connection is still logged and answers 502.

import { describe, expect, spyOn, test } from "bun:test";
import net from "node:net";

import { pass } from "./gate.ts";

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

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

describe("drive gate", () => {
  test("a sync app that leaves is not logged", async () => {
    const arrived = Promise.withResolvers<void>();
    const engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch() {
        arrived.resolve();
        return new Promise<Response>(() => {});
      },
    });
    try {
      const client = new AbortController();
      const log = await logged(async () => {
        const answer = pass(new Request("http://drive.example.test/dav/files", { signal: client.signal }), `127.0.0.1:${engine.port}`);
        await arrived.promise;
        client.abort();
        await answer;
      });
      expect(log).not.toContain("cannot reach the engine");
    } finally {
      await engine.stop(true);
    }
  });

  test("an engine that refuses the connection is logged and answers 502", async () => {
    const port = await closedPort();
    let response = new Response(null);
    const log = await logged(async () => {
      response = await pass(new Request("http://drive.example.test/dav/files"), `127.0.0.1:${port}`);
    });
    expect(response.status).toBe(502);
    expect(log).toContain("cannot reach the engine");
  });
});
