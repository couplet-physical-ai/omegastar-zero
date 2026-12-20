// A tiny MCP server for the checker's tests: stdio (newline-delimited JSON-RPC) by default,
// or streamable HTTP in JSON mode with `--http` (prints "listening <port>" once ready).
// FAKE_MCP_VARIANT=changed serves a slightly different tool list, to test the diff. =error answers
// tools/list with a JSON-RPC error. =env adds the PARITY_OUTER, EXTRA and OWN variables to initialize.
// =added serves a release's additions: the tool people_export after people_delete, and people_delete.receiver.

const variant = process.env.FAKE_MCP_VARIANT ?? "same";

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown> };

const tools = [
  {
    name: "whoami",
    description: "Who you are.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "people_get",
    description: "Get a person\n\nGET /api/v1/people/{id}",
    inputSchema:
      variant === "changed"
        ? { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }
        : { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "people_delete",
    description: "Delete a person\n\nDELETE /api/v1/people/{id}",
    inputSchema:
      variant === "added"
        ? { type: "object", properties: { id: { type: "string" }, receiver: { type: "string" } }, required: ["id"] }
        : { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  ...(variant === "added"
    ? [{ name: "people_export", description: "Export people\n\nGET /api/v1/people/export", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }]
    : []),
];

function answer(msg: Msg): object | undefined {
  if (msg.id === undefined) return undefined; // notification
  switch (msg.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: (msg.params?.protocolVersion as string | undefined) ?? "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "fake-server", version: "9.9.9" },
          instructions: "Fixture instructions.",
          ...(variant === "env" ? { env: { PARITY_OUTER: process.env.PARITY_OUTER, EXTRA: process.env.EXTRA, OWN: process.env.OWN } } : {}),
        },
      };
    case "tools/list": {
      if (variant === "error") return { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "tools are broken" } };
      // Two pages, to exercise nextCursor.
      const cursor = msg.params?.cursor;
      const list = variant === "changed" ? tools.filter((t) => t.name !== "people_delete") : tools;
      const page = cursor === "p2" ? list.slice(2) : list.slice(0, 2);
      return { jsonrpc: "2.0", id: msg.id, result: { tools: page, ...(cursor === "p2" ? {} : { nextCursor: "p2" }) } };
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
  }
}

if (process.argv.includes("--http")) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp") return new Response("not found", { status: 404 });
      if (req.headers.get("authorization") !== "Bearer omz_k_fixture") return new Response('{"error":{"code":"unauthorized"}}', { status: 401 });
      // No server-to-client event stream, as in JSON mode: the client's GET after the handshake gets 405.
      if (req.method === "GET") return new Response("method not allowed", { status: 405 });
      const accept = req.headers.get("accept") ?? "";
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return new Response("not acceptable", { status: 406 });
      const msg = (await req.json()) as Msg;
      if (msg.method !== "initialize" && req.headers.get("mcp-protocol-version") === null) {
        return new Response("missing MCP-Protocol-Version", { status: 400 });
      }
      const reply = answer(msg);
      if (!reply) return new Response(null, { status: 202 });
      // Answer tools/list as an event stream, everything else as JSON: the client must read both.
      if (msg.method === "tools/list") {
        return new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json(reply);
    },
  });
  console.log(`listening ${server.port}`);
} else {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line === "") continue;
      const reply = answer(JSON.parse(line) as Msg);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}
