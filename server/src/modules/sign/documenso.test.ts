import { describe, expect, test } from "bun:test";
import { type AddressInfo, createServer, type Socket } from "node:net";

import { F64, HttpClient, OmzError, f64, jsonText } from "../../core/index.ts";
import { Documenso, refused, refusedConnection } from "./documenso.ts";
import { idText } from "./model.ts";
import { asF64, asI64, asU64, get } from "./value.ts";

/** One request as it came over the wire: its head (request line and headers) and its body. */
interface Seen {
  head: string;
  body: Buffer;
}

/** The request line and the headers of `head`, names lower-cased (order and casing are the HTTP library's). */
function parseHead(head: string | undefined): { line: string; headers: Map<string, string> } {
  const [line = "", ...rest] = (head ?? "").split("\r\n");
  const headers = new Map<string, string>();
  for (const header of rest) {
    const colon = header.indexOf(":");
    headers.set(header.slice(0, colon).trim().toLowerCase(), header.slice(colon + 1).trim());
  }
  return { line, headers };
}

/** A raw HTTP/1.1 listener that keeps every request as sent and answers each with `reply`. */
async function rawServer(reply: (seen: Seen) => { status: number; body: string }) {
  const seen: Seen[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1");
        const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        const one = { head, body: Buffer.from(buffer.subarray(end + 4, end + 4 + length)) };
        buffer = buffer.subarray(end + 4 + length);
        seen.push(one);
        const answer = reply(one);
        const bytes = Buffer.from(answer.body);
        socket.write(`HTTP/1.1 ${answer.status} X\r\ncontent-length: ${bytes.length}\r\n\r\n`);
        socket.write(bytes);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    seen,
    base: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

describe("documenso", () => {
  test("refusals keep the engine's words", () => {
    const invalid = refused(400, `{"message":"title is required"}`);
    const body = invalid.body().error;
    expect(body.code).toBe("sign_invalid");
    expect(body.message).toContain("title is required");
    const missing = refused(404, "");
    expect(missing).toBeInstanceOf(OmzError);
    expect(missing.body().error.code).toBe("not_found");
    const failed = refused(500, "boom").body().error;
    expect(failed.code).toBe("sign_engine");
    expect(failed.message).toContain("500: boom");
    expect(refused(409, "{}").body().error.code).toBe("sign_conflict");
  });

  test("the client never shows its token", () => {
    const client = new Documenso(new HttpClient({}), "http://10.43.0.5:8780/", "api_secret");
    for (const shown of [
      Bun.inspect(client),
      String(client),
      JSON.stringify(client),
    ]) {
      expect(shown).toContain("http://10.43.0.5:8780");
      expect(shown).not.toContain("api_secret");
    }
  });

  test("uploads are laid out as the engine's multipart form", async () => {
    const engine = await rawServer(() => ({ status: 200, body: `{"id":1}` }));
    try {
      const client = new Documenso(new HttpClient({}), engine.base, "tok");
      const pdf = new TextEncoder().encode("%PDF-1.7");
      expect(await client.upload<unknown>("/envelope/create", { title: "A" }, 'a"b.pdf', pdf)).toEqual({ id: 1 });
      const [sent] = engine.seen;
      // FormData sends `payload` as plain text without a Content-Type, matching the engine's examples.
      // HTML form encoding writes a quote in the file name as %22.
      const mark = /content-type: multipart\/form-data; boundary=(\S+)\r\n/.exec(sent?.head ?? "")?.[1];
      expect(mark).toBeDefined();
      const body =
        `--${mark}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n{"title":"A"}\r\n` +
        `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="a%22b.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\r\n` +
        `--${mark}--\r\n`;
      expect(sent?.body.toString("latin1")).toBe(body);
      // What the engine reads: the path, the token, the form's type and the body's length.
      const { line, headers } = parseHead(sent?.head);
      expect(line).toBe("POST /api/v2/envelope/create HTTP/1.1");
      expect(headers.get("authorization")).toBe("Bearer tok");
      expect(headers.get("content-type")).toBe(`multipart/form-data; boundary=${mark}`);
      expect(headers.get("content-length")).toBe(String(body.length));
    } finally {
      engine.close();
    }
  });

  test("calls carry the person's token and the engine's answer", async () => {
    const engine = await rawServer((seen) =>
      seen.head.includes("/missing")
        ? { status: 404, body: `{"message":"no such"}` }
        : { status: 200, body: `{"ok":1}` },
    );
    try {
      const client = new Documenso(new HttpClient({}), `${engine.base}/`, "tok");
      expect(await client.get<{ ok: number }>("/envelope", [["page", "1"], ["query", "a b"]])).toEqual({ ok: 1 });
      const plain = parseHead(engine.seen[0]?.head);
      expect(plain.line).toBe("GET /api/v2/envelope?page=1&query=a+b HTTP/1.1");
      expect(plain.headers.get("authorization")).toBe("Bearer tok");
      expect(plain.headers.has("content-type")).toBe(false);
      expect(engine.seen[0]?.body.length).toBe(0);
      await client.get("/plain", []);
      expect(parseHead(engine.seen[1]?.head).line).toBe("GET /api/v2/plain HTTP/1.1");
      await expect(client.call("/missing", {})).rejects.toBeInstanceOf(OmzError);
      // `.json(body)`: the token, a JSON content type and the body `{}`.
      const call = parseHead(engine.seen[2]?.head);
      expect(call.line).toBe("POST /api/v2/missing HTTP/1.1");
      expect(call.headers.get("authorization")).toBe("Bearer tok");
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(engine.seen[2]?.body.toString()).toBe("{}");
    } finally {
      engine.close();
    }
  });

  test("an engine that does not answer is a 502 sign_engine", async () => {
    const closed = await rawServer(() => ({ status: 200, body: "{}" }));
    closed.close();
    const client = new Documenso(new HttpClient({}), closed.base, "tok");
    const failure = await client.get<unknown>("/envelope", [["page", "1"]]).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(OmzError);
    const error = failure as OmzError;
    expect([error.status(), error.body().error.code, error.kind]).toEqual([502, "sign_engine", "domain"]);
    expect(error.body().error.message.startsWith("the signing engine does not answer: ")).toBe(true);
  });

  test("a connection refused while a new engine pod takes over is asked again, and answers", async () => {
    const first = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}") });
    const port = first.port;
    await first.stop(true);
    let back: ReturnType<typeof Bun.serve> | undefined;
    const reopen = setTimeout(() => {
      back = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });
    }, 700);
    try {
      const client = new Documenso(new HttpClient({}), `http://127.0.0.1:${port}`, "tok");
      expect(await client.get<unknown>("/envelope", [])).toEqual({ ok: true });
    } finally {
      clearTimeout(reopen);
      await back?.stop(true);
    }
  });

  test("only a refused connection is asked again", () => {
    expect(refusedConnection(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(refusedConnection(new Error("wrapped", { cause: { code: "ConnectionRefused" } }))).toBe(true);
    expect(refusedConnection(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))).toBe(false);
    expect(refusedConnection(new Error("timed out"))).toBe(false);
  });

  // Engine answers are serde_json `Value`s. Fractional and exponent values stay `f64`.
  // A value such as `7.0` is not an `i64` and prints as `7.0`. Object keys sort, as in serde's output.
  test("answers and bodies keep serde's numbers", async () => {
    const engine = await rawServer((seen) => ({
      status: 200,
      body: seen.head.startsWith("GET /api/v2/bom")
        ? "\ufeff{}"
        : `{"z":1,"id":7.0,"page":2,"x":12.5,"big":18446744073709551615,"e":1e2}`,
    }));
    try {
      const client = new Documenso(new HttpClient({}), engine.base, "tok");
      const answer = await client.post<unknown>("/x", { title: "A", meta: { width: f64(10) }, id: 3 });
      expect(engine.seen[0]?.body.toString()).toBe(`{"id":3,"meta":{"width":10.0},"title":"A"}`);
      expect(Object.keys(answer as object)).toEqual(["big", "e", "id", "page", "x", "z"]);
      expect(get(answer, "id")).toBeInstanceOf(F64);
      expect(asI64(get(answer, "id"))).toBeUndefined();
      expect(idText(answer, "id")).toBe("7.0");
      expect(asI64(get(answer, "page"))).toBe(2);
      expect(asF64(get(answer, "x"))).toBe(12.5);
      expect(asI64(get(answer, "big"))).toBeUndefined();
      expect(asU64(get(answer, "big"))).toBe(18446744073709551615n);
      expect(idText(answer, "big")).toBe("18446744073709551615");
      expect(idText(answer, "e")).toBe("100.0");
      expect(jsonText(answer)).toBe(`{"big":18446744073709551615,"e":100.0,"id":7.0,"page":2,"x":12.5,"z":1}`);
      await expect(client.get("/bom", [])).rejects.toBeInstanceOf(OmzError);
    } finally {
      engine.close();
    }
  });
});
