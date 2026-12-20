// The data golden/cli/fixtures.json makes on the server under test, and the cases and frame scenarios that use it.
// A fake API stands in for the server: it answers the five requests and records what it was sent.

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs, serverFixtures } from "./check.ts";
import { caseFixtures, loadCases, runCases, type CliOptions } from "./lib/cli.ts";
import {
  failedFixtures,
  fillFixtureBytes,
  fillFixtures,
  fixtureNames,
  fixturePairs,
  fixtureProblem,
  FIXTURES_FILE,
  loadFixtures,
  parseFixtures,
  runFixtures,
  type FixtureResult,
} from "./lib/fixtures.ts";
import { checkHttp, checkStdio, loadGolden, normalizeLine, normalizeString, scenarioFixtures, type FramesOptions } from "./lib/mcpframes.ts";
import { emptyContext, normalizeText } from "./lib/normalize.ts";
import type { Section } from "./lib/report.ts";

const HERE = import.meta.dir;
const GOLDEN = join(HERE, "golden");
const REAL_FIXTURES = join(GOLDEN, "cli", FIXTURES_FILE);
const FIXTURE_DIR = join(HERE, "fixtures");
const BUN = process.execPath;
const quoted = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;
const FAKE_CLI = `${quoted(BUN)} ${quoted(join(FIXTURE_DIR, "fake-omzero.ts"))}`;
const FAKE_FRAMES = join(FIXTURE_DIR, "fake-mcp-frames.ts");
const FP = "ab".repeat(32);
const KEY = "omz_k_admin";

// What the fake API answers: a person id and a page id are uuids, project and task ids engine ids.
const PERSON = "0193f1d2-7c4e-7a1b-9f00-0000000000aa";
const PROJECT = "proj4k2v9x7q1m3n5b8c0z6w";
const TASK = "task8h2j4k6l8m0n2p4q6r8s";
const PAGE = "0193f1d2-7c4e-7a1b-9f00-0000000000bb";
const VALUES = new Map([
  ["person_id", PERSON],
  ["project_id", PROJECT],
  ["task_id", TASK],
  ["page_id", PAGE],
]);
const MADE: FixtureResult = { values: VALUES, failures: new Map() };

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

/** A stand-in API for the fixture requests; `override` answers a request in its place. */
function fakeApi(override: (method: string, path: string) => Response | undefined = () => undefined) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const text = await req.text();
      seen.push({ method: req.method, path, auth: req.headers.get("authorization"), body: text === "" ? undefined : (JSON.parse(text) as unknown) });
      const custom = override(req.method, path);
      if (custom !== undefined) return custom;
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      switch (`${req.method} ${path}`) {
        case "GET /api/me":
          return Response.json({ id: PERSON, name: "Ada Example" });
        case "POST /api/v1/tasks/projects":
          return Response.json({ id: PROJECT, key: "PAR" }, { status: 201 });
        case "POST /api/v1/tasks/projects/PAR/tasks":
          return Response.json({ id: TASK, ref: "PAR-1" }, { status: 201 });
        case "GET /api/v1/docs/me":
          return Response.json({ default_space_key: "~admin" });
        case "POST /api/v1/docs/pages":
          return Response.json({ id: PAGE, title: "Parity page" }, { status: 201 });
        default:
          return Response.json({ error: { code: "not_found" } }, { status: 404 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

// The cases spawn the fake CLI and bridge, which takes a while on a busy machine.
setDefaultTimeout(120_000);

const HTTP = { token: KEY, insecure: false, timeoutSeconds: 10 };
const REQUESTS = loadFixtures(REAL_FIXTURES);

let apis: ReturnType<typeof fakeApi>[] = [];
const api = (override?: (method: string, path: string) => Response | undefined) => {
  const a = fakeApi(override);
  apis.push(a);
  return a;
};
afterEach(() => {
  for (const a of apis) a.stop();
  apis = [];
});

describe("golden/cli/fixtures.json", () => {
  test("five requests as the admin: who I am, the project PAR, a task assigned to me, my own space, a page in it", () => {
    expect(REQUESTS.map((r) => `${r.method} ${r.path} ${Object.entries(r.capture).map(([k, v]) => `${k}=${v}`).join(",")}`)).toEqual([
      "GET /api/me person_id=/id",
      "POST /api/v1/tasks/projects project_id=/id",
      "POST /api/v1/tasks/projects/PAR/tasks task_id=/id",
      "GET /api/v1/docs/me ",
      "POST /api/v1/docs/pages page_id=/id",
    ]);
    expect(REQUESTS.map((r) => r.body)).toEqual([
      undefined,
      { name: "Parity", key: "PAR" },
      { title: "Parity task", assignee_id: "<fixture:person_id>" },
      undefined,
      { space_key: "~admin", title: "Parity page", format: "markdown", content: "Hello parity." },
    ]);
    // The task engine starts in the background, so the tasks requests wait out its 503.
    expect(REQUESTS.map((r) => r.wait_seconds)).toEqual([undefined, 300, 300, undefined, undefined]);
  });

  const bad: [string, unknown, string][] = [
    ["not a list", { method: "GET" }, "expected a list of requests"],
    ["a method in lower case", [{ method: "get", path: "/api/me", capture: { a_id: "/id" } }], "[0].method"],
    ["a path without /", [{ method: "GET", path: "api/me", capture: { a_id: "/id" } }], "[0].path"],
    ["no capture", [{ method: "GET", path: "/api/me" }], "[0].capture"],
    ["a wait that is no whole number of seconds", [{ method: "GET", path: "/api/me", capture: {}, wait_seconds: 0.5 }], "[0].wait_seconds"],
    ["a placeholder before its capture", [{ method: "POST", path: "/x", body: { a: "<fixture:b_id>" }, capture: { b_id: "/id" } }], "uses <fixture:b_id> before a request captures it"],
    ["a placeholder in the path before its capture", [{ method: "GET", path: "/x/<fixture:a_id>", capture: { b_id: "/id" } }], "uses <fixture:a_id>"],
    ["a name captured twice", [{ method: "GET", path: "/a", capture: { a_id: "/id" } }, { method: "GET", path: "/b", capture: { a_id: "/id" } }], "a_id is captured twice"],
    ["a name that is no fixture name", [{ method: "GET", path: "/a", capture: { "Page-Id": "/id" } }], "Page-Id is not a fixture name"],
    ["a capture that is no JSON pointer", [{ method: "GET", path: "/a", capture: { a_id: "id" } }], "capture.a_id: expected a JSON pointer"],
  ];
  for (const [what, value, message] of bad) {
    test(`a broken file fails to load: ${what}`, () => {
      expect(() => parseFixtures(value)).toThrow(message);
    });
  }
});

describe("placeholders", () => {
  test("names, filling, and placeholders without a value", () => {
    expect([...fixtureNames("a <fixture:page_id> b <fixture:task_id> <fixture:page_id> <fixture:Bad> <fixture:>")]).toEqual(["page_id", "task_id"]);
    expect(fillFixtures("docs page get <fixture:page_id> <fixture:other>", VALUES)).toBe(`docs page get ${PAGE} <fixture:other>`);
  });

  test("bytes: invalid UTF-8 stays as it is, values go in as UTF-8, no placeholder returns the same bytes", () => {
    const raw = new Uint8Array([0xff, ...new TextEncoder().encode(" <fixture:page_id>\n")]);
    expect([...fillFixtureBytes(raw, new Map([["page_id", "é1"]]))]).toEqual([0xff, 0x20, 0xc3, 0xa9, 0x31, 0x0a]);
    const plain = new TextEncoder().encode("{}\n");
    expect(fillFixtureBytes(plain, VALUES)).toBe(plain);
  });

  test("normalization pairs go longest value first, so a value inside another never wins", () => {
    expect(fixturePairs({ values: new Map([["a_id", "abcd1234"], ["b_id", "abcd1234-long"]]), failures: new Map() })).toEqual([
      ["abcd1234-long", "<fixture:b_id>"],
      ["abcd1234", "<fixture:a_id>"],
    ]);
  });

  test("a fixture without a value is a problem named by its failure, or by the file", () => {
    const result: FixtureResult = { values: new Map([["person_id", PERSON]]), failures: new Map([["page_id", "POST /api/v1/docs/pages answered 409: taken"]]) };
    expect(fixtureProblem(["person_id"], result)).toBeUndefined();
    expect(fixtureProblem(["person_id", "page_id"], result)).toBe("fixture page_id: POST /api/v1/docs/pages answered 409: taken");
    expect(fixtureProblem(["nope_id"], result)).toBe(`fixture nope_id: no request of ${FIXTURES_FILE} captures it`);
    expect(failedFixtures(REQUESTS, "down").failures.get("task_id")).toBe("down");
  });
});

describe("normalization: a captured value becomes <fixture:NAME> before the uuid and timestamp rules", () => {
  const ctx = { ...emptyContext(), versions: ["0.2.5"], fixtures: fixturePairs(MADE) };
  const OTHER = "0193f1d2-7c4e-7a1b-9f00-0000000000cc";

  test("CLI (lib/normalize.ts)", () => {
    expect(normalizeText(`${PERSON} ${OTHER} ${PROJECT} ${TASK}x 2026-12-20T08:24:24.609485Z`, ctx)).toBe("<fixture:person_id> <uuid> <fixture:project_id> <fixture:task_id>x <timestamp>");
    // Without fixtures the uuid rule takes it, and an engine id stays.
    expect(normalizeText(`${PERSON} ${PROJECT}`, { ...ctx, fixtures: [] })).toBe(`<uuid> ${PROJECT}`);
  });

  test("MCP frames (lib/mcpframes.ts)", () => {
    const n = { urls: [], versions: ["0.2.5"], fixtures: fixturePairs(MADE) };
    expect(normalizeString(`${PAGE}|${OTHER}|${TASK}`, n)).toBe("<fixture:page_id>|<uuid>|<fixture:task_id>");
    expect(normalizeLine(`{"id":1,"result":{"text":"{\\"id\\":\\"${PAGE}\\"}","id":"${PAGE}"}}`, n)).toBe('{"id":1,"result":{"text":"{\\"id\\":\\"<fixture:page_id>\\"}","id":"<fixture:page_id>"}}');
  });

  test("the recorded goldens keep no raw id, timestamp or engine id, and the rule leaves them as they are", () => {
    const recorded = ["live-call--keys-list", "live-call--keys-list-json", "live-call--tasks-list", "live-call--tasks-list-json", "live-call--docs-page-get", "live-call--docs-page-get-json"];
    const cases = loadCases(join(GOLDEN, "cli")).filter((c) => recorded.includes(c.id));
    expect(cases.map((c) => c.id).toSorted()).toEqual(recorded.toSorted());
    for (const c of cases) {
      expect(c.stdout).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|\d{4}-\d{2}-\d{2}T|\b[a-z0-9]{24}\b|127\.0\.0\.1/);
      expect(normalizeText(c.stdout, ctx)).toBe(c.stdout);
    }
    // The tasks and page cases name fixtures (the keys list does not); only the page cases fill one into their args.
    expect(Object.fromEntries(cases.map((c) => [c.id, [...caseFixtures(c)].toSorted()]))).toEqual({
      "live-call--docs-page-get": ["page_id", "person_id"],
      "live-call--docs-page-get-json": ["page_id", "person_id"],
      "live-call--keys-list": [],
      "live-call--keys-list-json": [],
      "live-call--tasks-list": ["person_id", "project_id", "task_id"],
      "live-call--tasks-list-json": ["person_id", "project_id", "task_id"],
    });
    expect(cases.filter((c) => c.args.some((a) => a.includes("<fixture:"))).map((c) => c.id).toSorted()).toEqual(["live-call--docs-page-get", "live-call--docs-page-get-json"]);
  });
});

describe("runFixtures against a fake API", () => {
  test("every request in order, as the admin; a captured value fills the later bodies", async () => {
    const a = api();
    const r = await runFixtures(REQUESTS, `${a.url}/`, HTTP);
    expect([...r.values]).toEqual([...VALUES]);
    expect(r.failures.size).toBe(0);
    expect(a.seen.map((s) => `${s.method} ${s.path} ${s.auth}`)).toEqual([
      `GET /api/me Bearer ${KEY}`,
      `POST /api/v1/tasks/projects Bearer ${KEY}`,
      `POST /api/v1/tasks/projects/PAR/tasks Bearer ${KEY}`,
      `GET /api/v1/docs/me Bearer ${KEY}`,
      `POST /api/v1/docs/pages Bearer ${KEY}`,
    ]);
    expect(a.seen[2]?.body).toEqual({ title: "Parity task", assignee_id: PERSON });
  });

  test("a request with wait_seconds asks again while the answer is 503, then goes on", async () => {
    let refusals = 2;
    const a = api((m, p) => (m === "POST" && p === "/api/v1/tasks/projects/PAR/tasks" && refusals-- > 0 ? Response.json({ error: { code: "tasks_not_set_up" } }, { status: 503 }) : undefined));
    const r = await runFixtures(REQUESTS, a.url, HTTP);
    expect(r.failures.size).toBe(0);
    expect(a.seen.filter((x) => x.path === "/api/v1/tasks/projects/PAR/tasks").length).toBe(3);
  });

  test("a request answered with an error fails its own captures; the others are still made", async () => {
    const a = api((m, p) => (m === "POST" && p === "/api/v1/tasks/projects" ? Response.json({ error: { code: "conflict" } }, { status: 409 }) : undefined));
    const r = await runFixtures(REQUESTS, a.url, HTTP);
    expect(r.failures.get("project_id")).toBe('POST /api/v1/tasks/projects answered 409: {"error":{"code":"conflict"}}');
    expect([...r.values.keys()]).toEqual(["person_id", "task_id", "page_id"]);
  });

  test("a request that needs a failed value is not sent and fails with the reason", async () => {
    const a = api((_m, p) => (p === "/api/me" ? new Response("boom", { status: 500 }) : undefined));
    const r = await runFixtures(REQUESTS, a.url, HTTP);
    expect(r.failures.get("person_id")).toBe("GET /api/me answered 500: boom");
    expect(r.failures.get("task_id")).toBe("needs person_id, which failed: GET /api/me answered 500: boom");
    expect(a.seen.map((s) => s.path)).not.toContain("/api/v1/tasks/projects/PAR/tasks");
    expect([...r.values.keys()]).toEqual(["project_id", "page_id"]);
  });

  test("an answer that is no JSON, lacks the value, or holds something other than an id fails the capture", async () => {
    const cases: [Response, string][] = [
      [new Response("<html>"), "GET /api/me did not answer JSON: <html>"],
      [Response.json({ name: "Ada" }), "GET /api/me: /id of the answer is absent, not a string"],
      [Response.json({ id: 7 }), "GET /api/me: /id of the answer is 7, not a string"],
      [Response.json({ id: "abc" }), 'GET /api/me: /id of the answer is "abc", shorter than 8 characters'],
    ];
    for (const [answer, reason] of cases) {
      const a = api((_m, p) => (p === "/api/me" ? answer : undefined));
      expect((await runFixtures(REQUESTS, a.url, HTTP)).failures.get("person_id")).toBe(reason);
    }
  });

  test("an unreachable server fails every capture with one reason; no API key fails them without a request", async () => {
    const down = await runFixtures(REQUESTS, "http://127.0.0.1:1", { ...HTTP, timeoutSeconds: 5 });
    expect(down.values.size).toBe(0);
    const reasons = new Set(down.failures.values());
    expect(reasons.size).toBe(1);
    expect([...reasons][0]).toStartWith("GET http://127.0.0.1:1/api/me:");
    const a = api();
    const nokey = await runFixtures(REQUESTS, a.url, { ...HTTP, token: "" });
    expect(nokey.failures.get("page_id")).toBe("no API key to make it with (--token or --server-profile)");
    expect(a.seen).toEqual([]);
  });
});

/** A golden directory: cli/index.json with these cases and the real fixtures file. */
function cliGolden(dir: string, cases: object[]): void {
  mkdirSync(join(dir, "cli"), { recursive: true });
  writeFileSync(join(dir, "cli", "index.json"), JSON.stringify(cases));
  cpSync(REAL_FIXTURES, join(dir, "cli", FIXTURES_FILE));
}

const SERVER_ENV = { OMZ_URL: "<url>", OMZ_FINGERPRINT: "<fingerprint>", OMZ_API_KEY: "<api_key>" };
const PAGE_JSON = '{"id":"<fixture:page_id>","by":"<fixture:person_id>"}\n';
const CASES = [
  // The page id in a file path and argument, its content in the file: filled in, then normalized back.
  { id: "live-call--fx-file", args: ["cat", "<home>/<fixture:page_id>.json"], env: SERVER_ENV, needs: "server", exit: 0, stdout: PAGE_JSON, stderr: "", files: { "<home>/<fixture:page_id>.json": PAGE_JSON } },
  // A fixture in env: the fake prints its OMZ_API_KEY.
  { id: "live-call--fx-env", args: ["status"], env: { ...SERVER_ENV, OMZ_API_KEY: "<fixture:task_id>" }, needs: "server", exit: 0, stdout: "server <url> ok, key <fixture:task_id>, pin <fingerprint>\n", stderr: "" },
  // No fixture: as before.
  { id: "live-call--plain", args: ["status"], env: SERVER_ENV, needs: "server", exit: 0, stdout: "server <url> ok, key <api_key>, pin <fingerprint>\n", stderr: "" },
  { id: "version", args: ["--version"], env: {}, needs: "none", exit: 0, stdout: "omzero <version>\n", stderr: "" },
];

/** "case severity field: message" per finding. */
const cliLines = (s: Section) => s.findings.map((f) => `${f.group[0]?.split(":")[0]} ${f.severity} ${f.field}: ${f.message ?? ""}`);
/** "scenario | frame severity field: message" per finding. */
const frameLines = (s: Section) => s.findings.map((f) => `${f.group.join(" | ")} ${f.severity} ${f.field}: ${f.message ?? ""}`);

describe("CLI cases that name a fixture (runCases)", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-fixtures-cli-"));
    cliGolden(dir, CASES);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const SERVER = { url: "https://127.0.0.1:8443", apiKey: KEY, fingerprint: FP };
  const opts = (extra: Partial<CliOptions> = {}): CliOptions => ({ command: FAKE_CLI, goldenDir: join(dir, "cli"), server: SERVER, timeoutSeconds: 20, versions: ["0.2.5"], keepScratch: false, ...extra });

  test("with the fixtures made: filled into args, env and files, normalized back in the output, everything matches", () => {
    const s = runCases(loadCases(join(dir, "cli")), opts({ fixtures: MADE }));
    expect(cliLines(s)).toEqual([]);
    expect(s.skipped).toEqual([]);
    expect(s.stats.cases).toBe("4 golden / 4 selected / 4 run / 4 passed / 0 skipped");
  });

  test("the fixture rule runs before the uuid rule: a golden that says <uuid> where the fixture's id is fails", () => {
    const golden = join(dir, "cli2");
    cliGolden(golden, [{ ...CASES[0], stdout: '{"id":"<uuid>","by":"<fixture:person_id>"}\n' }]);
    const wrong = runCases(loadCases(join(golden, "cli")), { ...opts({ fixtures: MADE }), goldenDir: join(golden, "cli") });
    expect(cliLines(wrong)).toEqual(["live-call--fx-file error stdout: differs after normalization"]);
  });

  test("without fixtures (no live server) the cases that name one are skipped; the others run as before", () => {
    const s = runCases(loadCases(join(dir, "cli")), opts());
    expect(cliLines(s)).toEqual([]);
    expect(s.skipped.map((x) => `${x.id}: ${x.reason}`)).toEqual([
      `live-call--fx-file: needs the fixtures of golden/cli/${FIXTURES_FILE}, made on a live server (--live or --server-profile)`,
      `live-call--fx-env: needs the fixtures of golden/cli/${FIXTURES_FILE}, made on a live server (--live or --server-profile)`,
    ]);
    expect(s.stats.cases).toBe("4 golden / 4 selected / 2 run / 2 passed / 2 skipped");
  });

  test("a fixture that failed makes the cases that need it fail as could not run, never pass or skip", () => {
    const failed: FixtureResult = { values: new Map([...VALUES].filter(([k]) => k !== "page_id")), failures: new Map([["page_id", "POST /api/v1/docs/pages answered 409: taken"]]) };
    const s = runCases(loadCases(join(dir, "cli")), opts({ fixtures: failed }));
    expect(cliLines(s)).toEqual(["live-call--fx-file error fixtures: could not run: fixture page_id: POST /api/v1/docs/pages answered 409: taken"]);
    expect(s.stats.cases).toBe("4 golden / 4 selected / 4 run / 3 passed / 0 skipped");
    const down = runCases(loadCases(join(dir, "cli")), opts({ fixtures: failedFixtures(REQUESTS, "GET https://h/api/me: refused") }));
    expect(cliLines(down)).toEqual([
      "live-call--fx-file error fixtures: could not run: fixture page_id: GET https://h/api/me: refused",
      "live-call--fx-env error fixtures: could not run: fixture task_id: GET https://h/api/me: refused",
    ]);
  });

  test("without server access the server cases are skipped as before, fixtures or not", () => {
    const s = runCases(loadCases(join(dir, "cli")), opts({ server: {}, fixtures: MADE }));
    expect(s.skipped.map((x) => x.id)).toEqual(["live-call--fx-file", "live-call--fx-env", "live-call--plain"]);
    expect(cliLines(s)).toEqual([]);
  });
});

// Frame scenarios: the fake bridge's `echo` tool answers its arguments, so a filled page id comes back.
const echoSent = (id: number, args: object) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: args } });
const echoReply = (id: number, args: object) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(args) }], structuredContent: args, isError: false } });
const ECHO_ARGS = { id: "<fixture:page_id>", by: "<fixture:person_id>" };
const HTTP_HEADERS = { authorization: "Bearer <api_key>", "content-type": "application/json", accept: "application/json, text/event-stream" };

/** A golden directory with mcp-frames/index.json holding a stdio and an HTTP scenario on the fixtures, and one without. */
function framesGolden(dir: string): void {
  mkdirSync(join(dir, "mcp-frames"), { recursive: true });
  const stdioFrames = [{ n: 1, sent: echoSent(1, ECHO_ARGS), replies: [echoReply(1, ECHO_ARGS)] }];
  writeFileSync(join(dir, "mcp-frames", "stdio--fx.in"), `${stdioFrames.map((f) => f.sent).join("\n")}\n`);
  writeFileSync(join(dir, "mcp-frames", "stdio--plain.in"), `${echoSent(1, { a: 1 })}\n`);
  const env = { OMZ_URL: "<url>", OMZ_API_KEY: "<api_key>", OMZ_FINGERPRINT: "<fingerprint>" };
  const stdio = (id: string, frames: object[]) => ({ id, transport: "stdio", about: "", needs: "server", input: `${id}.in`, env, frames, exit: 0, stderr_empty: true, stderr: "" });
  const scenarios = [
    stdio("stdio--fx", stdioFrames),
    stdio("stdio--plain", [{ n: 1, sent: echoSent(1, { a: 1 }), replies: [echoReply(1, { a: 1 })] }]),
    {
      id: "http--fx",
      transport: "http",
      about: "",
      needs: "server",
      frames: [{ n: 1, method: "POST", headers: HTTP_HEADERS, sent: echoSent(2, ECHO_ARGS), replies: [echoReply(2, ECHO_ARGS)], http: { status: 200, content_type: "application/json", body_kind: "json-rpc" } }],
    },
  ];
  writeFileSync(join(dir, "mcp-frames", "index.json"), JSON.stringify({ format: 1, source: "fixtures.test.ts", scenarios }));
}

describe("frame scenarios that name a fixture", () => {
  let dir = "";
  let child: ChildProcess | undefined;
  let base = "";
  const OPTIONS: FramesOptions = { timeoutSeconds: 20, versions: ["0.2.5"], http: { insecure: false, timeoutSeconds: 10 } };
  const SERVER = { url: "https://127.0.0.1:9", apiKey: "omz_k_fixture", fingerprint: FP };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "parity-fixtures-frames-"));
    framesGolden(dir);
    child = spawn(BUN, [FAKE_FRAMES, "--http"], { stdio: ["ignore", "pipe", "inherit"] });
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
    rmSync(dir, { recursive: true, force: true });
  });

  test("a scenario uses the fixtures its frames or its stdin name", () => {
    const loaded = loadGolden(join(dir, "mcp-frames"));
    expect(loaded.golden.scenarios.map((s) => [s.id, [...scenarioFixtures(s, loaded.inputs.get(s.id))].toSorted()])).toEqual([
      ["stdio--fx", ["page_id", "person_id"]],
      ["stdio--plain", []],
      ["http--fx", ["page_id", "person_id"]],
    ]);
    const real = loadGolden(join(GOLDEN, "mcp-frames"));
    const named = real.golden.scenarios.filter((s) => scenarioFixtures(s, real.inputs.get(s.id)).size > 0).map((s) => s.id);
    expect(named.toSorted()).toEqual(["http--added-fields", "stdio--added-fields"]);
  });

  test("stdio: the stdin is filled in and the replies normalized back", async () => {
    const s = await checkStdio(loadGolden(join(dir, "mcp-frames")), `${quoted(BUN)} ${quoted(FAKE_FRAMES)}`, SERVER, { ...OPTIONS, fixtures: MADE });
    expect(frameLines(s)).toEqual([]);
    expect(s.stats).toMatchObject({ scenarios: 2, frames: 2, "replies matching": 2 });
  });

  test("HTTP: the request body is filled in and the replies normalized back", async () => {
    const s = await checkHttp(loadGolden(join(dir, "mcp-frames")), base, { apiKey: "omz_k_fixture" }, { ...OPTIONS, fixtures: MADE });
    expect(frameLines(s)).toEqual([]);
    expect(s.stats).toMatchObject({ scenarios: 1, "replies matching": 1 });
  });

  test("without fixtures they are skipped; a failed fixture is a could-not-run error; the other scenarios run as before", async () => {
    const loaded = loadGolden(join(dir, "mcp-frames"));
    const cmd = `${quoted(BUN)} ${quoted(FAKE_FRAMES)}`;
    const none = await checkStdio(loaded, cmd, SERVER, OPTIONS);
    expect(none.skipped.map((x) => `${x.id}: ${x.reason}`)).toEqual([`stdio--fx: needs the fixtures of golden/cli/${FIXTURES_FILE}, made on a live server (--live or --server-profile)`]);
    expect(frameLines(none)).toEqual([]);
    expect(none.stats).toMatchObject({ scenarios: 1 });
    const down = failedFixtures(REQUESTS, "GET https://h/api/me: refused");
    expect(frameLines(await checkStdio(loaded, cmd, SERVER, { ...OPTIONS, fixtures: down }))).toEqual(["stdio--fx error fixtures: could not run: fixture page_id: GET https://h/api/me: refused"]);
    const http = await checkHttp(loaded, base, { apiKey: "omz_k_fixture" }, { ...OPTIONS, fixtures: down });
    expect(frameLines(http)).toEqual(["http--fx error fixtures: could not run: fixture page_id: GET https://h/api/me: refused"]);
    expect((await checkHttp(loaded, base, { apiKey: "omz_k_fixture" }, OPTIONS)).skipped.map((x) => x.id)).toEqual(["http--fx"]);
  });

  test("the fixture rule runs before the uuid rule: a golden reply that says <uuid> where the fixture's id is fails", async () => {
    const loaded = loadGolden(join(dir, "mcp-frames"));
    const frame = loaded.golden.scenarios.find((s) => s.id === "stdio--fx")?.frames[0];
    if (frame === undefined) throw new Error("no frame");
    frame.replies = [echoReply(1, { ...ECHO_ARGS, id: "<uuid>" })];
    const s = await checkStdio(loaded, `${quoted(BUN)} ${quoted(FAKE_FRAMES)}`, SERVER, { ...OPTIONS, fixtures: MADE });
    expect(s.findings.filter((f) => f.severity === "error").map((f) => f.field)).toEqual(["reply/result/content/0/text/(json)/id", "reply/result/structuredContent/id"]);
  });
});

describe("check.ts: the fixtures are made once per run and shared by --cli and the frame replay", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-fixtures-check-"));
    cliGolden(dir, CASES);
    framesGolden(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("serverFixtures: one run per server and key, none without a URL or an API key", async () => {
    const a = api();
    const args = parseArgs(["--golden", dir, "--cli", "omzero", "--live", a.url, "--token", KEY], {});
    const first = await serverFixtures(args);
    expect(await serverFixtures(args)).toBe(first as FixtureResult);
    expect(await serverFixtures(args, `${a.url}/`)).toBe(first as FixtureResult);
    expect(await serverFixtures(args, `${a.url.replace("http://", "HTTP://")}//`)).toBe(first as FixtureResult);
    expect([...(first?.values ?? new Map())]).toEqual([...VALUES]);
    expect(a.seen).toHaveLength(5);
    expect(await serverFixtures(parseArgs(["--golden", dir, "--cli", "omzero", "--live", a.url], {}))).toBeUndefined();
    expect(await serverFixtures(parseArgs(["--golden", dir, "--cli", "omzero", "--token", KEY], {}))).toBeUndefined();
  });

  /** check.ts with a server profile naming the fake API, the fake CLI and the fake stdio bridge. */
  async function check(url: string): Promise<{ code: number | null; stdout: string }> {
    const profile = join(dir, `profile-${url.replace(/\D/g, "")}`);
    mkdirSync(join(profile, "omegastar-zero"), { recursive: true });
    writeFileSync(join(profile, "omegastar-zero", "profiles.toml"), `current = "default"\n\n[profiles.default]\nurl = "${url}"\napi_key = "${KEY}"\nfingerprint = "${FP}"\n`);
    const child = spawn(BUN, [join(HERE, "check.ts"), "--golden", dir, "--server-profile", profile, "--cli", FAKE_CLI, "--mcp-frames", `${quoted(BUN)} ${quoted(FAKE_FRAMES)}`], {
      env: { ...process.env, NO_COLOR: "1", OMZ_API_KEY: "", OMZ_FINGERPRINT: "", OMZ_PROFILE: "" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, stdout };
  }

  test("a live run makes the five requests once; the CLI cases and the stdio scenario both use them and match", async () => {
    const a = api();
    const r = await check(a.url);
    expect(r.stdout).toContain("parity: MATCH");
    expect(r.code).toBe(0);
    expect(a.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /api/me", "POST /api/v1/tasks/projects", "POST /api/v1/tasks/projects/PAR/tasks", "GET /api/v1/docs/me", "POST /api/v1/docs/pages"]);
  });

  test("a failed fixture request fails the run: the cases and scenarios that need it could not run", async () => {
    const a = api((m, p) => (m === "POST" && p === "/api/v1/docs/pages" ? Response.json({ error: { code: "forbidden" } }, { status: 403 }) : undefined));
    const r = await check(a.url);
    expect(r.code).toBe(1);
    const reason = 'could not run: fixture page_id: POST /api/v1/docs/pages answered 403: {"error":{"code":"forbidden"}}';
    expect(r.stdout.split("\n").filter((l) => l.includes(reason))).toHaveLength(2);
    expect(a.seen.filter((s) => s.path === "/api/v1/docs/pages")).toHaveLength(1);
  });
});

describe("the real golden/cli/index.json", () => {
  test("loads with the fixtures file next to it", () => {
    expect(readFileSync(REAL_FIXTURES, "utf8").endsWith("\n")).toBe(true);
    expect(loadCases(join(GOLDEN, "cli")).filter((c) => caseFixtures(c).size > 0).map((c) => c.id)).toEqual([
      "live-call--docs-page-get",
      "live-call--docs-page-get-json",
      "live-call--tasks-list",
      "live-call--tasks-list-json",
    ]);
  });
});
