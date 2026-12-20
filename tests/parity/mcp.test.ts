import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { JsonObject } from "./lib/json.ts";
import { captureHttp, captureStdio, commandAndEnv, compareMcp, goldenCapture, mcpEndpoint, mcpSection, shellWords } from "./lib/mcp.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const FAKE = join(FIXTURES, "fake-mcp.ts");
const golden = JSON.parse(readFileSync(join(FIXTURES, "mcp-golden.json"), "utf8"));
const BUN = process.execPath;

function quoted(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

describe("helpers", () => {
  test("shell words and leading assignments", () => {
    expect(shellWords(`a "b c" 'd e' f\\ g "h\\"i"`)).toEqual(["a", "b c", "d e", "f g", 'h"i']);
    expect(shellWords(`x ""`)).toEqual(["x", ""]);
    expect(shellWords(`a 'it'"'"'s' $HOME '$X' "$Y"`)).toEqual(["a", "it's", "$HOME", "$X", "$Y"]);
    expect(shellWords("a\tb\nc")).toEqual(["a", "b", "c"]);
    // shell-quote accepts an unterminated quote (the spawn then fails on its own) and turns ${X} into $X.
    expect(shellWords(`a "b`)).toEqual(["a", "b"]);
    for (const [line, what] of [
      ["a | b", "operator |"],
      ["a && b", "operator &&"],
      ["a > f", "operator >"],
      ["a *.ts", "glob *.ts"],
      ["a # note", "comment # note"],
    ]) {
      expect(() => shellWords(line as string)).toThrow(`shell operators, globs and comments are not supported (quote them): ${what}`);
    }
    expect(shellWords(`a '*.ts' "x|y" '#1'`)).toEqual(["a", "*.ts", "x|y", "#1"]);
    expect(commandAndEnv("OMZ_URL=https://h:1 A=b omzero mcp")).toEqual({ argv: ["omzero", "mcp"], env: { OMZ_URL: "https://h:1", A: "b" } });
  });

  test("the /mcp endpoint of a base URL", () => {
    expect(mcpEndpoint("https://h:8443")).toBe("https://h:8443/mcp");
    expect(mcpEndpoint("https://h:8443/")).toBe("https://h:8443/mcp");
    expect(mcpEndpoint("https://h:8443/mcp")).toBe("https://h:8443/mcp");
  });

  test("golden sections: stdio falls back to http, served_order is kept", () => {
    expect(goldenCapture(golden, "stdio")?.key).toBe("stdio");
    expect(goldenCapture({ http: golden.http }, "stdio")?.key).toBe("http (as stdio)");
    expect(goldenCapture(golden, "http")?.servedOrder).toEqual(["whoami", "people_get", "people_delete"]);
  });
});

describe("stdio round trip against fixtures/fake-mcp.ts", () => {
  test("same server: no findings, both tools/list pages read", async () => {
    const capture = await captureStdio(`${quoted(BUN)} ${quoted(FAKE)}`, {}, 20, "2025-06-18");
    expect(capture.pages).toBe(2);
    expect(capture.tools.map((t) => t.name)).toEqual(["whoami", "people_get", "people_delete"]);
    const s = mcpSection("t");
    compareMcp(goldenCapture(golden, "stdio") as NonNullable<ReturnType<typeof goldenCapture>>, capture, { versions: [] }, s);
    expect(s.findings).toEqual([]);
    expect(s.stats.tools).toBe("3 golden / 3 actual");
  });

  test("changed server: a removed tool and a changed input schema", async () => {
    const capture = await captureStdio(`FAKE_MCP_VARIANT=changed ${quoted(BUN)} ${quoted(FAKE)}`, {}, 20, "2025-06-18");
    const s = mcpSection("t");
    compareMcp(goldenCapture(golden, "stdio") as NonNullable<ReturnType<typeof goldenCapture>>, capture, { versions: [] }, s);
    expect(s.findings.map((f) => `${f.severity} ${f.group.join("/")} ${f.field} ${f.message ?? ""}`.trim())).toEqual([
      "error tools/people_delete tool only in golden",
      "error tools/people_get inputSchema/properties/id/format",
      "error tools/people_get inputSchema/properties/id/type",
    ]);
  });

  test("prose is binding: a changed tool description, title or instructions fails as BEHAVIOUR", () => {
    const g = goldenCapture(golden, "stdio") as NonNullable<ReturnType<typeof goldenCapture>>;
    const served = (g.servedOrder ?? []).map((n) => g.tools.find((t) => t.name === n)).filter((t) => t !== undefined);
    const actual = structuredClone({ transport: "stdio" as const, initialize: g.initialize, tools: served, pages: 1 });
    actual.initialize.instructions = "Other instructions.";
    const tool = actual.tools.find((t) => t.name === "people_get");
    if (tool) {
      tool.description = "Fetch a person";
      const props = (tool.inputSchema as JsonObject).properties as JsonObject;
      props.id = { ...(props.id as JsonObject), description: "The person's id" };
    }
    const s = mcpSection("t");
    compareMcp(g, actual, { versions: [] }, s);
    expect(s.findings.map((f) => `${f.severity} ${f.class ?? "behaviour"} ${f.group.join("/")} ${f.field}`)).toEqual([
      "error behaviour initialize instructions",
      "error behaviour tools/people_get description",
      "error behaviour tools/people_get inputSchema/properties/id/description",
    ]);
  });

  test("a command that exits early is an error with its stderr", async () => {
    await expect(captureStdio(`${quoted(BUN)} -e 'console.error("boom"); process.exit(3)'`, {}, 20, "2025-06-18")).rejects.toThrow(/^initialize: .*Connection closed; stderr: boom$/);
  });

  test("a command that cannot start, a JSON-RPC error and a silent server are errors naming the step", async () => {
    await expect(captureStdio("/nonexistent/omzero mcp", {}, 20, "2025-06-18")).rejects.toThrow(/^cannot start: .*ENOENT/);
    await expect(captureStdio(`FAKE_MCP_VARIANT=error ${quoted(BUN)} ${quoted(FAKE)}`, {}, 20, "2025-06-18")).rejects.toThrow("tools/list: MCP error -32603: tools are broken");
    await expect(captureStdio(`${quoted(BUN)} -e 'setTimeout(() => {}, 60000)'`, {}, 1, "2025-06-18")).rejects.toThrow("initialize: MCP error -32001: Request timed out");
  });

  test("the command gets the full environment, the extra variables and its own NAME=value words", async () => {
    process.env.PARITY_OUTER = "outer";
    try {
      const capture = await captureStdio(`FAKE_MCP_VARIANT=env OWN=own ${quoted(BUN)} ${quoted(FAKE)}`, { EXTRA: "extra", OWN: "lost" }, 20, "2025-06-18");
      expect(capture.initialize.env).toEqual({ PARITY_OUTER: "outer", EXTRA: "extra", OWN: "own" });
    } finally {
      delete process.env.PARITY_OUTER;
    }
  });
});

describe("streamable HTTP against fixtures/fake-mcp.ts --http", () => {
  let child: ChildProcess | undefined;
  let base = "";

  beforeAll(async () => {
    child = spawn(BUN, [FAKE, "--http"], { stdio: ["ignore", "pipe", "inherit"] });
    base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake server did not start")), 10000);
      child?.stdout?.on("data", (chunk: Buffer) => {
        const m = /listening (\d+)/.exec(chunk.toString());
        if (m) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${m[1]}`);
        }
      });
    });
  });

  afterAll(() => {
    child?.kill("SIGTERM");
  });

  test("initialize, notifications/initialized and a paged tools/list (JSON and event-stream answers)", async () => {
    const capture = await captureHttp(base, { token: "omz_k_fixture", insecure: false, timeoutSeconds: 10 }, "2025-06-18");
    expect(capture.transport).toBe("http");
    expect(capture.pages).toBe(2);
    const s = mcpSection("t");
    compareMcp(goldenCapture(golden, "http") as NonNullable<ReturnType<typeof goldenCapture>>, capture, { versions: [] }, s);
    expect(s.findings).toEqual([]);
  });

  test("a wrong credential is a clear error", async () => {
    await expect(captureHttp(`${base}/mcp`, { token: "omz_k_wrong", insecure: false, timeoutSeconds: 10 }, "2025-06-18")).rejects.toThrow('initialize: HTTP 401: Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":"unauthorized"}}');
  });
});
