// Tests `omzero mcp` against a real server with the MCP module.
// The stdio golden covers frames that MCP SDK transports can alter or drop.
// Cases include rejected schema lines, ids above 2^53, missing final newlines, and blank lines.
// It also covers null-id client errors and invalid UTF-8.
// Skips when `OMZ_TEST_DATABASE_URL` is unset.

import { expect, test } from "bun:test";

import { Actor, AppState, Config, OmzError, type Authenticator } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { Secret } from "../../lib/profile/index.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { router } from "../../server/index.ts";
import { Bridge, serve } from "../bridge.ts";
import { chain } from "../errors.ts";
import { handlerOf, Listener, nowV7, uuidFromU128 } from "./support-modules/harness.ts";

const TIMEOUT_MS = 120_000;

/// `omz_k_ada` is a key; no key is anonymous, any other key is refused.
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  if (value === "Bearer omz_k_ada") {
    return Promise.resolve(Actor.apiKey({ key_id: nowV7(), owner: uuidFromU128(0xadan), scopes: [] }));
  }
  return value === null ? Promise.resolve(Actor.anonymous()) : Promise.reject(OmzError.unauthorized());
};

async function* chunks(...parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    yield typeof part === "string" ? new TextEncoder().encode(part) : part;
  }
}

/// The lines `serve` writes for `input`, and what it threw.
async function bridge(url: string, key: string | undefined, ...input: (string | Uint8Array)[]) {
  const profile = key === undefined ? { url } : { url, apiKey: new Secret(key) };
  let out = "";
  const failed = await serve(new Bridge(profile), chunks(...input), async (text) => {
    out += text;
  }).then(
    () => undefined,
    (error: unknown) => chain(error),
  );
  return { lines: out.split("\n").filter((line) => line !== ""), failed };
}

/// `line` with the JSON string value of its first `"key"` replaced by `…`.
function mask(line: string, key: string): string {
  return line.replace(new RegExp(`"${key}":"(?:[^"\\\\]|\\\\.)*"`), `"${key}":"…"`);
}

const INIT =
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}\n';

test(
  "the stdio bridge answers every frame as the golden",
  async () => {
    const db = await TempDb.create();
    if (db === null) {
      return;
    }
    const listener = Listener.bind("127.0.0.1", 0);
    try {
      const state = AppState.new(Config.default(), [mcpSpec()], authenticate);
      await state.attachDb(await db.connect());
      listener.serve(handlerOf(await router(state)));
      const url = `http://${listener.localAddr()}`;
      const mcp = `${url}/mcp`;
      const invalid = (id: string) =>
        `{"error":{"code":-32603,"message":"${mcp} answered 400 Bad Request: {\\"jsonrpc\\":\\"2.0\\",${id}\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Invalid request: unrecognized JSON-RPC message\\"}}"}`;

      const { lines, failed } = await bridge(
        url,
        "omz_k_ada",
        INIT,
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_modules","arguments":{}}}\n',
        '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"no_such_tool","arguments":{}}}\n',
        '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":42}}\n',
        '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":[1,2]}\n',
        "{nope\n\n   \r\n",
        '{"jsonrpc":"2.0","id":8,"method":"ping"}\n',
        '[{"jsonrpc":"2.0","id":9,"method":"ping"},{"jsonrpc":"2.0","id":10,"method":"tools/list"}]\n',
        '{"jsonrpc":"2.0","id":11,"method":"no/such/method"}\n',
        '{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"x"}}\n',
        '{"jsonrpc":"2.0","id":12,"result":{}}\n{"foo":1}\n',
        '{"jsonrpc":"2.0","id":15.5,"method":"ping"}\n',
        '{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}\n',
        '{"jsonrpc":"2.0","id":17,"method":"ping"}',
      );
      expect(failed).toBeUndefined();
      const [initialize, tools, call, ...rest] = lines;
      expect(JSON.parse(initialize ?? "")).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18" } });
      expect(
        (JSON.parse(tools ?? "") as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
      ).toEqual(["whoami", "list_modules", "api_request"]);
      expect(JSON.parse(call ?? "")).toMatchObject({ id: 3, result: { isError: false } });
      // Parser details for refused params and parse errors are masked.
      // The surrounding frames are checked byte for byte.
      expect(rest.map((line, i) => (i === 1 ? mask(line, "detail") : i === 3 ? mask(line, "message") : line))).toEqual([
        '{"error":{"code":-32602,"message":"unknown tool no_such_tool"},"id":4,"jsonrpc":"2.0"}',
        '{"error":{"code":-32602,"data":{"detail":"…"},"message":"invalid parameters for tools/call"},"id":5,"jsonrpc":"2.0"}',
        `${invalid('\\"id\\":6,')},"id":6,"jsonrpc":"2.0"}`,
        '{"error":{"code":-32700,"message":"…"},"id":null,"jsonrpc":"2.0"}',
        '{"id":8,"jsonrpc":"2.0","result":{}}',
        '{"error":{"code":-32601,"message":"no/such/method"},"id":11,"jsonrpc":"2.0"}',
        '{"error":{"code":1,"message":"x"},"id":null,"jsonrpc":"2.0"}',
        `${invalid("")},"id":15.5,"jsonrpc":"2.0"}`,
        '{"id":9007199254740993,"jsonrpc":"2.0","result":{}}',
        '{"id":17,"jsonrpc":"2.0","result":{}}',
      ]);

      const anonymous = await bridge(url, undefined, INIT, '{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      expect(anonymous.lines).toEqual([
        `{"error":{"code":-32603,"message":"${mcp} answered 401 Unauthorized: {\\"error\\":{\\"code\\":\\"unauthorized\\",\\"message\\":\\"sign-in required\\",\\"hint\\":\\"Sign in, or send an API key as Authorization: Bearer.\\"}}"},"id":1,"jsonrpc":"2.0"}`,
      ]);

      const utf8 = await bridge(url, "omz_k_ada", '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', new Uint8Array([0xff, 0x0a]), INIT);
      expect(utf8.lines).toEqual(['{"id":1,"jsonrpc":"2.0","result":{}}']);
      expect(utf8.failed).toStartWith("reading stdin: ");
    } finally {
      await listener.stop();
      await db.drop();
    }
  },
  TIMEOUT_MS,
);
