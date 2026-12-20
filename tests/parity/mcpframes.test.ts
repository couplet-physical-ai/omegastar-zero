import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { frameTargets, parseArgs, UsageError } from "./check.ts";
import {
  alignReplies,
  applyAccepted,
  canonical,
  checkHttp,
  checkStdio,
  diffMessage,
  idText,
  loadGolden,
  normalizeLine,
  normalizeString,
  parseLossless,
  readBody,
  requestIds,
  splitInput,
  type FramesOptions,
} from "./lib/mcpframes.ts";
import type { Finding, Section } from "./lib/report.ts";

const HERE = import.meta.dir;
const FIXTURES = join(HERE, "fixtures");
const GOLDEN = join(FIXTURES, "mcp-frames");
const FAKE = join(FIXTURES, "fake-mcp-frames.ts");
const BUN = process.execPath;
const quoted = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;
const COMMAND = `${quoted(BUN)} ${quoted(FAKE)}`;
const OPTIONS: FramesOptions = { timeoutSeconds: 20, versions: ["0.2.5"], http: { insecure: false, timeoutSeconds: 10 } };
const enc = (s: string) => new TextEncoder().encode(s);
const msg = (s: string) => parseLossless(s);
const show = (g: string, a: string) => diffMessage(msg(g), msg(a)).map((d) => `${d.severity} ${d.cls} ${d.path}`).toSorted();
const replyIds = (...xs: string[]) => xs.map((x) => `{"jsonrpc":"2.0","id":${x},"result":{}}`);
const pairs = (g: string[], a: string[], requests: string[]) => alignReplies(g, a, new Set(requests)).map((p) => `${p.g ?? "-"}:${p.a ?? "-"}${p.moved ? " moved" : ""}`);
const targets = (argv: string[]) => frameTargets(parseArgs(argv, {})).map((t) => `${t.target}${t.auto ? " (auto)" : ""}`);

/** "severity class scenario | frame n | field" per finding, sorted. */
function summary(section: Section): string[] {
  return section.findings
    .map((f: Finding) => `${f.severity} ${f.class ?? "behaviour"} ${f.group.map((g) => g.replace(/^(frame \d+):.*/, "$1")).join(" | ")} | ${f.field}`)
    .toSorted();
}

const errors = (s: Section) => summary(s).filter((l) => l.startsWith("error"));

describe("lossless JSON and ids", () => {
  test("ids keep their exact JSON text", () => {
    const ids = ["0", "-1", "15.5", "1.0", "1", "9007199254740993", "9007199254740992", "12345678901234567890", '"s13"', '""', "null"];
    const texts = ids.map((id) => idText(parseLossless(`{"jsonrpc":"2.0","id":${id}}`)));
    expect(texts).toEqual(ids);
    expect(new Set(texts).size).toBe(ids.length);
    expect(idText(parseLossless('{"jsonrpc":"2.0","error":{}}'))).toBe("(none)");
    expect(idText(parseLossless('"x"'))).toBe("(none)");
  });

  test("canonical form: keys in any order, numbers as written, strings decoded", () => {
    expect(canonical(parseLossless('{"b":1.0,"a":[12345678901234567890,{"d":"\\u0041","c":null}]}'))).toBe('{"a":[12345678901234567890,{"c":null,"d":"A"}],"b":1.0}');
    expect(canonical(parseLossless('{"a":1}'))).not.toBe(canonical(parseLossless('{"a":1.0}')));
  });

  test("request ids of a frame, batches included", () => {
    expect(requestIds('{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}')).toEqual(["9007199254740993"]);
    expect(requestIds('[{"id":9},{"method":"n"},{"id":"x"}]')).toEqual(["9", '"x"']);
    expect(requestIds("{nope")).toEqual([]);
  });

  test("stdin splits on LF; a last line without newline is a frame of its own", () => {
    const frames = splitInput(enc('{"a":1}\r\n\n  \n{"b":2}'));
    expect(frames.map((f) => [new TextDecoder().decode(f.bytes), f.eol])).toEqual([
      ['{"a":1}\r', true],
      ["", true],
      ["  ", true],
      ['{"b":2}', false],
    ]);
    expect(splitInput(new Uint8Array())).toEqual([]);
    expect(splitInput(enc("x\n")).length).toBe(1);
  });
});

describe("normalization", () => {
  const n = { urls: ["https://127.0.0.1:17443"], apiKey: "omz_k_secret", fingerprint: "ab".repeat(32), versions: ["0.2.5", "0.3.0"] };

  test("key, URL, fingerprint forms, UUIDs and timestamps in any string; the version only as a whole string", () => {
    expect(normalizeString("cannot reach https://127.0.0.1:17443/mcp with omz_k_secret", n)).toBe("cannot reach <url>/mcp with <api_key>");
    expect(normalizeString(`pin ${"AB:".repeat(31)}AB and ${"ab".repeat(32)}`, n)).toBe("pin <fingerprint> and <fingerprint>");
    expect(normalizeString("id 0190a000-0000-7000-8000-000000000001 at 2026-12-19T22:00:03.123456Z", n)).toBe("id <uuid> at <timestamp>");
    expect(normalizeString("0.3.0", n)).toBe("<version>");
    expect(normalizeString("v0.2.5", n)).toBe("v0.2.5");
  });

  test("a reply line keeps its numbers; a tools/list result equal to the golden one becomes <tools/list>", () => {
    const tools = parseLossless('{"tools":[{"name":"a"}]}');
    expect(normalizeLine('{"id":12345678901234567890,"result":{"serverInfo":{"version":"0.3.0"},"x":1.0}}', n)).toBe('{"id":12345678901234567890,"result":{"serverInfo":{"version":"<version>"},"x":1.0}}');
    expect(normalizeLine('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"}]}}', n, tools)).toBe('{"jsonrpc":"2.0","id":2,"result":"<tools/list>"}');
    expect(normalizeLine("not json omz_k_secret", n)).toBe("not json <api_key>");
  });
});

describe("one reply against its golden", () => {
  test("the same message in another key order matches", () => {
    expect(show('{"jsonrpc":"2.0","id":1,"result":{"a":1,"b":[1.0]}}', '{"result":{"b":[1.0],"a":1},"id":1,"jsonrpc":"2.0"}')).toEqual([]);
  });

  test("error code is BEHAVIOUR, error message and prose data are WORDING", () => {
    const g = '{"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"invalid parameters","data":{"detail":"invalid type"}}}';
    expect(show(g, '{"jsonrpc":"2.0","id":5,"error":{"code":-32601,"message":"invalid parameters","data":{"detail":"invalid type"}}}')).toEqual(["error behaviour /error/code"]);
    expect(show(g, '{"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"bad params","data":{"detail":"expected a string"}}}')).toEqual([
      "warning wording /error/data",
      "warning wording /error/message",
    ]);
    expect(show(g, '{"jsonrpc":"2.0","id":5,"error":{"code":-32602,"message":"invalid parameters"}}')).toEqual(["warning wording /error/data"]);
    expect(show('{"jsonrpc":"2.0","id":5,"error":{"code":1,"message":"m"}}', '{"jsonrpc":"2.0","id":5,"error":{"code":1,"message":"m","data":"why"}}')).toEqual(["warning wording /error/data"]);
    const structured = '{"jsonrpc":"2.0","id":5,"error":{"code":1,"message":"m","data":{"retry":true,"why":"busy"}}}';
    expect(show(structured, structured.replace("busy", "later"))).toEqual(["warning wording /error/data/why"]);
    expect(show(structured, structured.replace("true", "false"))).toEqual(["error behaviour /error/data/retry"]);
  });

  test("the id echoed back is compared as JSON text", () => {
    expect(show('{"jsonrpc":"2.0","id":9007199254740993,"result":{}}', '{"jsonrpc":"2.0","id":9007199254740992,"result":{}}')).toEqual(["error behaviour /id"]);
    expect(show('{"jsonrpc":"2.0","id":1.0,"result":{}}', '{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual(["error behaviour /id"]);
    expect(show('{"jsonrpc":"2.0","id":"7","result":{}}', '{"jsonrpc":"2.0","id":7,"result":{}}')).toEqual(["error behaviour /id"]);
  });

  test("a result where the golden has an error is BEHAVIOUR; result values compare losslessly", () => {
    expect(show('{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"x"}}', '{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual(["error behaviour /"]);
    expect(show('{"jsonrpc":"2.0","id":1,"result":{"n":12345678901234567890}}', '{"jsonrpc":"2.0","id":1,"result":{"n":12345678901234567000}}')).toEqual(["error behaviour /result/n"]);
  });

  test("a tool error: its texts are WORDING except the status and code they start with", () => {
    const g = '{"jsonrpc":"2.0","id":18,"result":{"content":[{"type":"text","text":"404 not_found: route not found"}],"structuredContent":{"error":{"code":"not_found","message":"route not found"}},"isError":true}}';
    const reworded = g.replaceAll("route not found", "no such route");
    expect(show(g, reworded)).toEqual(["warning wording /result/content/0/text", "warning wording /result/structuredContent/error/message"]);
    const otherCode = g.replace("404 not_found:", "404 missing:").replace('"code":"not_found"', '"code":"missing"');
    expect(show(g, otherCode)).toEqual(["error behaviour /result/content/0/text", "error behaviour /result/structuredContent/error/code", "warning wording /result/content/0/text"]);
  });

  test("JSON in a text content compares as JSON; only its formatting differing is a warning", () => {
    const g = '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\\"b\\":1,\\"a\\":2}"}]}}';
    expect(show(g, g.replace('{\\"b\\":1,\\"a\\":2}', '{\\"a\\": 2, \\"b\\": 1}'))).toEqual(["warning behaviour /result/content/0/text"]);
    expect(show(g, g.replace('\\"a\\":2', '\\"a\\":3'))).toEqual(["error behaviour /result/content/0/text/(json)/a"]);
  });
});

describe("pairing replies", () => {
  test("by id in order; missing and unexpected replies", () => {
    expect(pairs(replyIds("1", "2", "3"), replyIds("1", "3"), ["1", "2", "3"])).toEqual(["0:0", "1:-", "2:1"]);
    expect(pairs(replyIds("1", "3"), replyIds("1", "2", "3"), ["1", "2", "3"])).toEqual(["0:0", "-:1", "1:2"]);
  });

  test("an id echoed wrongly pairs with the reply it stands for; a reply out of order is moved", () => {
    expect(pairs(replyIds("1", "9007199254740993", "3"), replyIds("1", "9007199254740992", "3"), ["1", "9007199254740993", "3"])).toEqual(["0:0", "1:1", "2:2"]);
    expect(pairs(replyIds("0", "1", "2"), replyIds("1", "2", "0"), ["0", "1", "2"])).toEqual(["0:2 moved", "1:0", "2:1"]);
  });
});

describe("bodies", () => {
  test("kinds of HTTP answer bodies", () => {
    expect(readBody(null, new Uint8Array()).kind).toBe("empty");
    expect(readBody("application/json", enc('{"jsonrpc":"2.0","id":1,"result":{}}'))).toMatchObject({ kind: "json-rpc", messages: ['{"jsonrpc":"2.0","id":1,"result":{}}'] });
    expect(readBody("application/json", enc('[{"jsonrpc":"2.0","id":1,"result":{}}]')).kind).toBe("json-rpc-batch");
    expect(readBody("application/json", enc('{"error":{"code":"unauthorized"}}')).kind).toBe("json");
    expect(readBody(null, enc("Method Not Allowed")).kind).toBe("text");
    expect(readBody("text/event-stream", enc('event: message\ndata: {"id":2}\n\n'))).toMatchObject({ kind: "sse", messages: ['{"id":2}'] });
    // Event-stream rules (eventsource-parser): CRLF, "data:" without a space, data lines of one event joined,
    // empty priming events and comments skipped, an unterminated last event not delivered.
    expect(readBody("text/event-stream", enc('id: 1\ndata:\n\n: ping\n\ndata:{"id":3}\r\n\r\ndata: {"a":\ndata: 1}\n\ndata: {"cut":1}')).messages).toEqual(['{"id":3}', '{"a":\n1}']);
  });
});

describe("stdio scenarios against fixtures/fake-mcp-frames.ts", () => {
  const loaded = loadGolden(GOLDEN);
  const run = (variants: string, server = {}) => checkStdio(loaded, `FAKE_FRAMES=${variants} ${COMMAND}`, server, OPTIONS);

  test("the same behaviour: no findings; a scenario that needs a server is skipped without one", async () => {
    const s = await run("");
    expect(s.failure).toBeUndefined();
    expect(summary(s)).toEqual([]);
    expect(s.skipped.map((x) => x.id)).toEqual(["stdio--server"]);
    expect(s.stats).toMatchObject({ scenarios: 2, frames: 20, "golden replies": 13, "replies matching": 13 });
  });

  test("with a server, placeholders are filled and the URL in messages normalized", async () => {
    const s = await run("", { url: "https://127.0.0.1:4/", apiKey: "omz_k_x", fingerprint: "cd".repeat(32) });
    expect(s.skipped).toEqual([]);
    expect(summary(s)).toEqual([]);
  });

  test("a missing reply, a different error code, unexpected replies to a batch and a notification", async () => {
    expect(errors(await run("drop-reply"))).toEqual(["error behaviour stdio--mini | frame 12 | reply"]);
    expect(errors(await run("error-code"))).toEqual(["error behaviour stdio--mini | frame 5 | reply/error/code"]);
    expect(errors(await run("batch-replies"))).toEqual(["error behaviour stdio--mini | frame 9 | reply", "error behaviour stdio--mini | frame 9 | reply"]);
    expect(errors(await run("notify-reply"))).toEqual(["error behaviour stdio--mini | frame 2 | reply"]);
  });

  test("reworded messages and stderr are WORDING only", async () => {
    const s = await run("reworded");
    expect(summary(s)).toEqual([
      "warning wording stdio--bad-utf8 | stderr (wording)",
      "warning wording stdio--mini | frame 16 | reply/error/message (wording)",
      "warning wording stdio--mini | frame 5 | reply/error/message (wording)",
      "warning wording stdio--mini | frame 6 | reply/error/message (wording)",
    ]);
  });

  test("ids through JS numbers: 9007199254740993 echoed as 9007199254740992 is BEHAVIOUR", async () => {
    const s = await run("lossy-ids");
    expect(errors(s)).toEqual(["error behaviour stdio--mini | frame 15 | reply/id", "error behaviour stdio--mini | frame 16 | reply/id"]);
    expect(s.findings.find((f) => f.group[1]?.startsWith("frame 15"))?.message).toBe("id echoed as 9007199254740992, golden 9007199254740993");
  });

  test("a last line without newline must be answered", async () => {
    expect(errors(await run("no-eol-drop"))).toEqual(["error behaviour stdio--mini | frame 17 | reply"]);
  });

  test("invalid UTF-8 on stdin must end the bridge with exit 1 and a message on stderr", async () => {
    expect(errors(await run("utf8-lenient"))).toEqual([
      "error behaviour stdio--bad-utf8 | exit code",
      "error behaviour stdio--bad-utf8 | frame 2 | reply",
      "error behaviour stdio--bad-utf8 | frame 3 | reply",
      "error behaviour stdio--bad-utf8 | stderr",
    ]);
  });

  test("results: a changed value and a changed tools/list are BEHAVIOUR; JSON text in another key order is a warning", async () => {
    expect(errors(await run("result-change"))).toEqual([
      "error behaviour stdio--mini | frame 4 | reply/result/content/0/text/(json)/items/0/enabled",
      "error behaviour stdio--mini | frame 4 | reply/result/structuredContent/items/0/enabled",
    ]);
    expect(errors(await run("tools-change"))).toEqual(["error behaviour stdio--mini | frame 3 | reply/result/tools"]);
    expect(summary(await run("embedded-order"))).toEqual(["warning behaviour stdio--mini | frame 4 | reply/result/content/0/text"]);
  });

  test("replies out of order are a warning", async () => {
    expect(summary(await run("reorder"))).toEqual(["warning behaviour stdio--mini | frame 12 | reply order"]);
  });

  test("a command that cannot start is a failure", async () => {
    const s = await checkStdio(loaded, "/nonexistent/omzero mcp", {}, OPTIONS);
    expect(s.failure).toContain("cannot start");
  });
});

describe("HTTP scenarios against fixtures/fake-mcp-frames.ts --http", () => {
  let child: ChildProcess | undefined;
  let base = "";
  const loaded = loadGolden(GOLDEN);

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

  const run = (variants: string) => checkHttp(loaded, variants === "" ? base : `${base}/v/${variants}/mcp`, { apiKey: "omz_k_fixture" }, OPTIONS);

  test("the same behaviour: no findings", async () => {
    const s = await run("");
    expect(s.failure).toBeUndefined();
    expect(summary(s)).toEqual([]);
    expect(s.stats).toMatchObject({ scenarios: 1, frames: 7, "golden replies": 4, "replies matching": 4 });
  });

  test("without an API key the scenarios are skipped", async () => {
    const s = await checkHttp(loaded, base, {}, OPTIONS);
    expect(s.skipped.map((x) => x.id)).toEqual(["http--mini"]);
  });

  test("HTTP status, Content-Type, body kind and a session header are BEHAVIOUR", async () => {
    expect(errors(await run("status"))).toEqual(["error behaviour http--mini | frame 6 | HTTP status"]);
    expect(errors(await run("ctype"))).toEqual(["error behaviour http--mini | frame 1 | Content-Type", "error behaviour http--mini | frame 1 | body"]);
    expect(errors(await run("notify-200"))).toEqual([
      "error behaviour http--mini | frame 2 | Content-Type",
      "error behaviour http--mini | frame 2 | HTTP status",
      "error behaviour http--mini | frame 2 | body",
      "error behaviour http--mini | frame 2 | reply",
    ]);
    expect(errors(await run("session")).filter((l) => l.endsWith("Mcp-Session-Id")).length).toBe(7);
  });

  test("ids and error codes as over stdio; reworded bodies are WORDING", async () => {
    expect(errors(await run("lossy-ids"))).toEqual(["error behaviour http--mini | frame 4 | reply/id"]);
    expect(summary(await run("reworded"))).toEqual(["warning wording http--mini | frame 6 | body (wording)", "warning wording http--mini | frame 7 | body/error/message (wording)"]);
  });

  test("an unreachable server is a failure", async () => {
    const s = await checkHttp(loaded, "http://127.0.0.1:1", { apiKey: "omz_k_fixture" }, OPTIONS);
    expect(s.failure).toBeDefined();
  });
});

describe("check.ts", () => {
  let golden = "";

  beforeAll(() => {
    golden = mkdtempSync(join(tmpdir(), "omz-parity-frames-"));
    mkdirSync(join(golden, "mcp-frames"));
    cpSync(GOLDEN, join(golden, "mcp-frames"), { recursive: true });
  });

  afterAll(() => {
    rmSync(golden, { recursive: true, force: true });
  });

  test("arguments: --mcp-frames is repeatable and a check of its own; --mcp-scenarios; --no-mcp-frames", () => {
    const a = parseArgs(["--mcp-frames", "omzero mcp", "--mcp-frames=https://h:1", "--mcp-scenarios", "^stdio--"], {});
    expect(a.mcpFrames).toEqual(["omzero mcp", "https://h:1"]);
    expect(a.mcpScenarios?.source).toBe("^stdio--");
    expect(() => parseArgs(["--mcp-frames", "x", "--mcp-scenarios", "("], {})).toThrow(UsageError);
    expect(parseArgs(["--live", "https://h:1", "--no-mcp-frames"], {}).noMcpFrames).toBe(true);
  });

  test("--live and an http --mcp add the HTTP frames, and an --mcp command the stdio frames when a server is known", () => {
    expect(targets(["--live", "https://h:1/", "--mcp", "omzero mcp"])).toEqual(["https://h:1/mcp (auto)", "omzero mcp (auto)"]);
    expect(targets(["--mcp", "omzero mcp"])).toEqual([]);
    expect(targets(["--live", "https://h:1", "--mcp-frames", "https://other:2", "--mcp-frames", "omzero mcp", "--mcp", "omzero mcp"])).toEqual(["https://other:2", "omzero mcp"]);
    expect(targets(["--live", "https://h:1", "--mcp", "omzero mcp", "--no-mcp-frames"])).toEqual([]);
    expect(targets(["--mcp", "https://h:1", "--live", "https://h:1/"])).toEqual(["https://h:1/mcp (auto)"]);
    expect(targets(["--mcp", "https://h:1/mcp", "--mcp", "omzero mcp"])).toEqual(["https://h:1/mcp (auto)"]);
  });

  const check = (args: string[]) => {
    const r = spawnSync(BUN, [join(HERE, "check.ts"), "--golden", golden, ...args], { encoding: "utf8", timeout: 120000, env: { ...process.env, NO_COLOR: "1", OMZ_API_KEY: "", OMZ_FINGERPRINT: "" } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  test("a matching command exits 0; a BEHAVIOUR difference exits 1; WORDING fails only with --strict-wording", () => {
    const same = check(["--mcp-frames", COMMAND]);
    expect(same.stderr).toBe("");
    expect(same.code).toBe(0);
    expect(same.stdout).toContain("frames over stdio");
    expect(same.stdout).toContain("parity: MATCH");
    expect(same.stdout).toContain("stdio--server: needs a live server (<url>, <api_key>, <fingerprint>)");
    const changed = check(["--mcp-frames", `FAKE_FRAMES=error-code ${COMMAND}`, "--json"]);
    expect(changed.code).toBe(1);
    expect(JSON.parse(changed.stdout)).toMatchObject({ ok: false, behaviour: { errors: 1 } });
    const reworded = check(["--mcp-frames", `FAKE_FRAMES=reworded ${COMMAND}`]);
    expect(reworded.code).toBe(0);
    expect(reworded.stdout).toContain("== WORDING (release notes)");
    expect(check(["--mcp-frames", `FAKE_FRAMES=reworded ${COMMAND}`, "--strict-wording"]).code).toBe(1);
  });

  test("--server-profile names the server for stdio scenarios; OMZ_* words of the command are ignored", () => {
    const config = join(golden, "config");
    mkdirSync(join(config, "omegastar-zero"), { recursive: true });
    writeFileSync(join(config, "omegastar-zero", "profiles.toml"), `current = "t"\n\n[profiles.t]\nurl = "https://127.0.0.1:4"\nfingerprint = "${"cd".repeat(32)}"\napi_key = "omz_k_x"\n`);
    const r = check(["--mcp-frames", `OMZ_URL=https://x:9 ${COMMAND}`, "--server-profile", config, "--mcp-scenarios", "^stdio--server$"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("OMZ_URL of the command ignored");
    expect(r.stdout).toContain("scenarios 1");
  });

  test("a missing golden is a usage error for --mcp-frames", () => {
    const empty = mkdtempSync(join(tmpdir(), "omz-parity-nogolden-"));
    try {
      const r = spawnSync(BUN, [join(HERE, "check.ts"), "--golden", empty, "--mcp-frames", COMMAND], { encoding: "utf8", timeout: 60000 });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("mcp-frames");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

const perms = (line: string): { structured: string[]; text: string[] } => {
  const r = JSON.parse(line) as { result: { structuredContent: { permissions: string[] }; content: { text: string }[] } };
  return { structured: r.result.structuredContent.permissions, text: (JSON.parse(r.result.content[0]?.text ?? "{}") as { permissions: string[] }).permissions };
};
const reply = (list: string[]) =>
  JSON.stringify({ jsonrpc: "2.0", id: 21, result: { content: [{ type: "text", text: JSON.stringify({ permissions: list }) }], structuredContent: { permissions: list }, isError: false } });

describe("accepted v0.3.0 additions (golden/mcp-frames/accepted.json)", () => {

  test("the real golden: whoami in the three script scenarios expects the config API permissions after v0.2.5's 60 (and the named v0.3.0 ones)", () => {
    const { golden } = loadGolden(join(import.meta.dir, "golden", "mcp-frames"));
    // The named v0.3.0 permissions: golden/added-0.3.0.json, mcp_frames, the insert into whoami's frame 32.
    type Insert = { frames: { n: number; tool: string }[]; array: string; items: { value: unknown }[] };
    const inserts = (JSON.parse(readFileSync(join(import.meta.dir, "golden", "added-0.3.0.json"), "utf8")) as { mcp_frames: { insert: Insert[] } }).mcp_frames.insert;
    const named = inserts
      .filter((i) => i.array === "permissions" && i.frames.some((f) => f.n === 32 && f.tool === "whoami"))
      .flatMap((i) => i.items.map((item) => item.value as string));
    for (const id of ["http--script", "stdio--script", "stdio--script-pin-colons"]) {
      const frame = golden.scenarios.find((s) => s.id === id)?.frames.find((f) => f.n === 32);
      const p = perms(frame?.replies[0] ?? "{}");
      // v0.2.5's 60, the named v0.3.0 ones in place, then the three accepted config API permissions at the end.
      expect(named.length).toBeGreaterThan(0);
      expect(p.structured).toHaveLength(60 + named.length + 3);
      expect(p.text).toEqual(p.structured);
      for (const value of named) expect(p.structured).toContain(value);
      expect(p.structured.slice(-3)).toEqual(["x.parity-sample:read", "x.parity-sample:write", "x.parity-sample:admin"]);
    }
  });

  test("a v0.2.5-shaped answer is now a difference, and a broken entry fails loading", () => {
    const golden = {
      format: 1 as const,
      source: "t",
      scenarios: [{ id: "s", about: "", needs: "none" as const, transport: "http" as const, frames: [{ n: 1, method: "POST", headers: {}, sent: '{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"whoami","arguments":{}}}', replies: [reply(["a"])], http: { status: 200, content_type: "application/json", body_kind: "json" as const } }] }],
    };
    applyAccepted(golden, [{ scenarios: ["s"], frame: 1, tool: "whoami", append: { permissions: ["b"] }, reason: "", ref: "" }]);
    const expected = golden.scenarios[0]?.frames[0]?.replies[0] ?? "";
    expect(diffMessage(parseLossless(expected), parseLossless(reply(["a", "b"])))).toEqual([]);
    expect(diffMessage(parseLossless(expected), parseLossless(reply(["a"]))).length).toBeGreaterThan(0);
    expect(() => applyAccepted(golden, [{ scenarios: ["s"], frame: 1, tool: "people_get", append: { permissions: ["b"] }, reason: "", ref: "" }])).toThrow("does not call people_get");
    expect(() => applyAccepted(golden, [{ scenarios: ["s"], frame: 9, tool: "whoami", append: { permissions: ["b"] }, reason: "", ref: "" }])).toThrow("no such frame");
  });
});
