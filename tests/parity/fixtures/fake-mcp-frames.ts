// Stand-in for `omzero mcp` over stdio, the default transport, and `POST /mcp` over HTTP.
// With `--http`, it prints "listening <port>".
// Its frames match v0.2.5 for fixtures/mcp-frames/.
//
// Set `FAKE_FRAMES` for stdio variants. For HTTP, use `/v/<variants>/mcp`.
// List variants as comma-separated values:
//
//   drop-reply      omits the reply to ping id 0.
//   error-code      returns -32601 for unknown tools, not -32602.
//   reworded        changes error messages, stderr, and error bodies. WORDING only.
//   lossy-ids       passes ids through JS numbers. 9007199254740993 becomes 9007199254740992.
//   batch-replies   answers each batch member separately.
//
//   notify-reply    sends an error reply to notifications.
//   no-eol-drop     ignores a final line without a newline.
//   utf8-lenient    reports invalid UTF-8 as a parse error, continues, and exits 0.
//   result-change   reports a disabled module in list_modules.
//   embedded-order  reorders list_modules text keys. The JSON stays the same.
//
//   tools-change    omits a tool from tools/list.
//   reorder         sends the reply to id 0 after the next reply.
//   status          returns 404 for GET /mcp.
//   ctype           answers initialize as an event stream.
//   notify-200      answers notifications with status 200 and a JSON body.
//   session         includes an Mcp-Session-Id header in replies.
//
// The tool `echo` is not listed. It answers its arguments as its result, for the fixture tests.

import { isLosslessNumber, parse, stringify } from "lossless-json";

type V = unknown;
type Obj = Record<string, V>;

const isObj = (v: V): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v) && !isLosslessNumber(v);

export const TOOLS = [
  { name: "whoami", description: "Who you are.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "list_modules", description: "List modules.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
];

const MODULES = { items: [{ enabled: true, id: "people", kind: "built_in", name: "People" }], next_cursor: null };

export class Fake {
  private held: string[] = [];

  constructor(private readonly variants: Set<string>) {}

  has(v: string): boolean {
    return this.variants.has(v);
  }

  parse(text: string): V {
    return this.has("lossy-ids") ? JSON.parse(text) : parse(text);
  }

  write(v: V): string {
    return (this.has("lossy-ids") ? JSON.stringify(v) : stringify(v)) ?? "null";
  }

  /** The server's answer to one message, or undefined for none (a notification). Errors without an id are rejections (HTTP 400). */
  answer(msg: V): { status: number; reply?: Obj } {
    if (Array.isArray(msg)) return { status: 400, reply: { jsonrpc: "2.0", error: { code: -32600, message: "Invalid request: unrecognized JSON-RPC message" } } };
    if (!isObj(msg) || typeof msg.method !== "string") {
      return { status: 400, reply: { jsonrpc: "2.0", error: { code: -32600, message: "stateless server does not accept JSON-RPC responses" } } };
    }
    if (!("id" in msg)) {
      if (this.has("notify-reply") || this.has("notify-200")) return { status: 200, reply: { jsonrpc: "2.0", id: null, error: { code: -32601, message: "notification answered" } } };
      return { status: 202 };
    }
    let id = msg.id;
    const text = isLosslessNumber(id) ? id.value : typeof id === "number" ? String(id) : undefined;
    if (text !== undefined) {
      if (/^-?\d+\.0+$/.test(text)) id = parse(text.replace(/\.0+$/, ""));
      else if (!/^-?\d+$/.test(text) || BigInt(text) > 9223372036854775807n) {
        return { status: 400, reply: { jsonrpc: "2.0", error: { code: -32600, message: "Invalid request: unrecognized JSON-RPC message" } } };
      }
    } else if (typeof id !== "string") {
      return { status: 400, reply: { jsonrpc: "2.0", error: { code: -32600, message: "Invalid request: unrecognized JSON-RPC message" } } };
    }
    const ok = (result: V) => ({ status: 200, reply: { jsonrpc: "2.0", id, result } as Obj });
    const fail = (code: number, message: string, data?: V) => ({ status: 200, reply: { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } } as Obj });
    const params = isObj(msg.params) ? msg.params : {};
    switch (msg.method) {
      case "initialize":
        return ok({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "0.2.5" }, instructions: "Fixture." });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: this.has("tools-change") ? TOOLS.slice(0, 1) : TOOLS });
      case "tools/call": {
        if (params.name === "echo") {
          const args = isObj(params.arguments) ? params.arguments : {};
          return ok({ content: [{ type: "text", text: this.write(args) }], structuredContent: args, isError: false });
        }
        if (params.name === "list_modules") {
          const modules = this.has("result-change") ? { ...MODULES, items: [{ ...MODULES.items[0], enabled: false }] } : MODULES;
          const moduleText = this.has("embedded-order") ? JSON.stringify({ next_cursor: null, items: [{ name: "People", kind: "built_in", id: "people", enabled: true }] }) : JSON.stringify(modules);
          return ok({ content: [{ type: "text", text: moduleText }], structuredContent: modules, isError: false });
        }
        if (this.has("error-code")) return fail(-32601, `unknown tool ${String(params.name)}`);
        return fail(-32602, this.has("reworded") ? `no tool named ${String(params.name)}` : `unknown tool ${String(params.name)}`);
      }
      default:
        return fail(-32601, String(msg.method));
    }
  }

  /** What the stdio bridge writes for one line, as v0.2.5's `omzero mcp` does. */
  line(line: string, url: string): string[] {
    if (line.trim() === "") return [];
    let msg: V;
    try {
      msg = this.parse(line);
    } catch (error) {
      const message = this.has("reworded") ? "that is not JSON" : (error as Error).message;
      return [this.write({ error: { code: -32700, message }, id: null, jsonrpc: "2.0" })];
    }
    if (isObj(msg) && "error" in msg && msg.id === null) return [this.write(msg)];
    if (Array.isArray(msg) && this.has("batch-replies")) return msg.flatMap((m) => this.line(this.write(m), url));
    const { status, reply } = this.answer(msg);
    if (status >= 300 || (reply !== undefined && !("id" in reply))) {
      if (isObj(msg) && "id" in msg && "method" in msg) {
        const body = JSON.stringify(reply);
        const message = this.has("reworded") ? `the server said ${status}` : `${url}/mcp answered ${status} Bad Request: ${body}`;
        return [this.write({ error: { code: -32603, message }, id: msg.id, jsonrpc: "2.0" })];
      }
      return [];
    }
    if (reply === undefined) return [];
    if (this.has("drop-reply") && isObj(msg) && isLosslessNumber(msg.id) && msg.id.value === "0") return [];
    return [this.write(reply)];
  }

  /** Replies to write now; with `reorder`, the reply to id 0 waits for the next one. */
  release(lines: string[]): string[] {
    if (!this.has("reorder")) return lines;
    const out: string[] = [];
    for (const l of lines) {
      if (/"id":0[,}]/.test(l)) this.held.push(l);
      else {
        out.push(l);
        out.push(...this.held.splice(0));
      }
    }
    return out;
  }
}

function variantsOf(text: string | undefined): Set<string> {
  return new Set((text ?? "").split(",").filter((v) => v !== ""));
}

async function stdio(): Promise<void> {
  const fake = new Fake(variantsOf(process.env.FAKE_FRAMES));
  const url = (process.env.OMZ_URL ?? "").replace(/\/+$/, "");
  const strict = new TextDecoder("utf-8", { fatal: true });
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const input = Buffer.concat(chunks);
  let start = 0;
  const pieces: { bytes: Buffer; eol: boolean }[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0x0a) {
      pieces.push({ bytes: input.subarray(start, i), eol: true });
      start = i + 1;
    }
  }
  if (start < input.length) pieces.push({ bytes: input.subarray(start), eol: false });
  let out = "";
  let code = 0;
  for (const piece of pieces) {
    if (!piece.eol && fake.has("no-eol-drop")) break;
    let line: string;
    try {
      line = strict.decode(piece.bytes);
    } catch {
      if (!fake.has("utf8-lenient")) {
        process.stderr.write(fake.has("reworded") ? "error: stdin is not UTF-8\n" : "error: reading stdin: invalid utf-8 sequence of 1 bytes from index 0\n");
        code = 1;
        break;
      }
      line = piece.bytes.toString("utf8");
    }
    for (const reply of fake.release(fake.line(line, url))) out += `${reply}\n`;
  }
  for (const reply of fake.release([])) out += `${reply}\n`;
  process.stdout.write(out, () => process.exit(code));
}

function http(): void {
  const enc = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const m = /^(?:\/v\/([^/]*))?\/mcp$/.exec(path);
      if (!m) return new Response(enc.encode("not found"), { status: 404 });
      const fake = new Fake(variantsOf(m[1]));
      const headers: Record<string, string> = fake.has("session") ? { "mcp-session-id": "s1" } : {};
      if (req.headers.get("authorization") !== "Bearer omz_k_fixture") {
        const message = fake.has("reworded") ? "please sign in" : "sign-in required";
        return new Response(enc.encode(JSON.stringify({ error: { code: "unauthorized", message, hint: "Send an API key." } })), { status: 401, headers: { ...headers, "content-type": "application/json" } });
      }
      if (req.method !== "POST") {
        if (fake.has("status")) return new Response(enc.encode("Not Found"), { status: 404, headers });
        return new Response(enc.encode(fake.has("reworded") ? "Method not allowed here" : "Method Not Allowed"), { status: 405, headers });
      }
      let msg: V;
      try {
        msg = fake.parse(await req.text());
      } catch (error) {
        return new Response(enc.encode(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: `Parse error: ${(error as Error).message}` } })), { status: 400, headers: { ...headers, "content-type": "application/json" } });
      }
      const { status, reply } = fake.answer(msg);
      if (reply === undefined) return new Response(null, { status, headers });
      const body = fake.write(reply);
      if (fake.has("ctype") && isObj(msg) && msg.method === "initialize") {
        return new Response(enc.encode(`event: message\ndata: ${body}\n\n`), { status, headers: { ...headers, "content-type": "text/event-stream" } });
      }
      return new Response(enc.encode(body), { status, headers: { ...headers, "content-type": "application/json" } });
    },
  });
  process.stdout.write(`listening ${server.port}\n`);
}

if (import.meta.main) {
  if (process.argv.includes("--http")) http();
  else await stdio();
}
