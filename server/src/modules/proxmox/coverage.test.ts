// Every Proxmox route has an operation ID, which gives it an MCP tool on `/mcp` and an `omzero` command.
// The table lists the complete Proxmox API. This test follows `coverage_tests.rs`.
//
// The `omzero` command lookup is the one the Rust CLI used (`find` below): this worktree has no TS CLI to ask.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Hono } from "hono";

import { compareUtf8, type OmzEnv, onError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { spec } = await import("./index.ts");

const BASE = "/api/v1/proxmox";

/** Method, path under `BASE`, operation id. */
const TABLE: readonly [string, string, string][] = [
  ["GET", "/overview", "proxmox.overview"],
  ["GET", "/events", "proxmox.events"],
  ["GET", "/nodes/{id}", "proxmox.node_get"],
  ["GET", "/guests", "proxmox.guest_list"],
  ["GET", "/storage", "proxmox.storage_list"],
  ["GET", "/history", "proxmox.history"],
  ["GET", "/tasks", "proxmox.task_list"],
  ["GET", "/tasks/{node}/{upid}/log", "proxmox.task_log"],
  ["GET", "/journal", "proxmox.journal"],
  ["GET", "/alerts", "proxmox.alert_list"],
  ["GET", "/settings", "proxmox.settings_get"],
  ["PUT", "/settings", "proxmox.settings_put"],
  ["GET", "/hosts", "proxmox.host_list"],
  ["POST", "/hosts", "proxmox.host_add"],
  ["DELETE", "/hosts/{id}", "proxmox.host_remove"],
  ["POST", "/hosts/{id}/test", "proxmox.host_test"],
  ["POST", "/enroll-codes", "proxmox.enroll_code"],
  ["GET", "/enroll.sh", "proxmox.enroll_script"],
  ["POST", "/enroll", "proxmox.enroll"],
];

/** The `POST`s that only read, flagged `x-omz-read-only`. */
const READ_ONLY_POSTS: readonly string[] = ["proxmox.host_test"];

/** Streams that never end, which a one-shot command cannot show. */
const STREAMS: readonly string[] = ["proxmox.events"];

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

interface Op {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  pathParams: string[];
  destructive: boolean;
  readOnly: boolean;
}

type Json = Record<string, unknown>;

function document(): Json {
  return JSON.parse(JSON.stringify(spec().openapi())) as Json;
}

const sorted = (items: Iterable<string>): string[] => [...new Set(items)].toSorted(compareUtf8);

/** The operations the way omz-mcp and the CLI read them: every method with an `operationId`, by id. */
function operations(doc: Json): Map<string, Op> {
  const found = new Map<string, Op>();
  for (const [path, item] of Object.entries(doc.paths as Record<string, Json>)) {
    for (const method of METHODS) {
      const op = item[method] as Json | undefined;
      if (op === undefined) continue;
      const id = op.operationId;
      if (typeof id !== "string") continue;
      const text = (key: string): string => (typeof op[key] === "string" ? (op[key] as string) : "");
      const params = ((op.parameters as Json[] | undefined) ?? [])
        .filter((p) => p.in === "path")
        .flatMap((p) => (typeof p.name === "string" ? [p.name] : []));
      expect(found.has(id), `${id} is used twice`).toBe(false);
      found.set(id, {
        method: method.toUpperCase(),
        path,
        summary: text("summary"),
        description: text("description"),
        tags: ((op.tags as unknown[] | undefined) ?? []).flatMap((t) => (typeof t === "string" ? [t] : [])),
        pathParams: sorted(params),
        destructive: op["x-omz-destructive"] === true,
        readOnly: op["x-omz-read-only"] === true,
      });
    }
  }
  return new Map([...found.entries()].toSorted(([a], [b]) => compareUtf8(a, b)));
}

function templateParams(path: string): string[] {
  return sorted(
    path.split("/").flatMap((seg) => (seg.startsWith("{") && seg.endsWith("}") ? [seg.slice(1, -1)] : [])),
  );
}

function toolName(id: string): string {
  return id.replaceAll(".", "_");
}

function commandWords(id: string): string[] {
  return id
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter((w) => w !== "");
}

function normalize(text: string): string {
  return text.replace(/[_-]/g, ".").toLowerCase();
}

/** The operation `omzero` runs for `words`: the longest leading run that names an operation id. */
function find(ids: readonly string[], words: readonly string[]): [string, number] | null {
  for (let n = words.length; n >= 1; n -= 1) {
    const name = normalize(words.slice(0, n).join("."));
    const id = ids.find((candidate) => normalize(candidate) === name);
    if (id !== undefined) return [id, n];
  }
  return null;
}

function filled(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      switch (seg) {
        case "{id}":
          return "00000000-0000-7000-8000-000000000000";
        case "{node}":
          return "omzlab%2Fpve-1";
        case "{upid}":
          return "UPID:pve-1:0001:0002:6B22D22F:vzdump:102:root@pam:";
        default:
          return seg;
      }
    })
    .join("/");
}

/** A response axum's router gave for a path or method it does not serve: 404 or 405 with no body. */
function routed(code: number, body: string): boolean {
  return !(code === 404 || code === 405) || body !== "";
}

const docs = (path: string): string => readFileSync(new URL(`../../../../docs/${path}`, import.meta.url), "utf8");

/** Words of an `omzero proxmox …` line, without the quoted body or the trailing comment. */
function exampleWords(line: string): string[] {
  const head = line.split("  #")[0] ?? "";
  const words = head.split(/\s+/).filter((w) => w !== "").slice(1);
  const out: string[] = [];
  for (const word of words) {
    if (word.startsWith("--") || word.startsWith("'")) break;
    out.push(word);
  }
  return out;
}

describe("proxmox coverage", () => {
  test("the operations are exactly the table", () => {
    const ops = operations(document());
    const listed = new Set(TABLE.map(([m, p, id]) => `${m} ${BASE}${p} ${id}`));
    const served = new Set([...ops].map(([id, op]) => `${op.method} ${op.path} ${id}`));
    const missing = [...listed].filter((x) => !served.has(x));
    const extra = [...served].filter((x) => !listed.has(x));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
  });

  test("every operation explains itself to an agent", () => {
    for (const [id, op] of operations(document())) {
      expect(op.summary.trim(), `${id}: no summary`).not.toBe("");
      expect([...op.description].length, `${id}: description under 80 characters: ${op.description}`).toBeGreaterThanOrEqual(
        80,
      );
      expect(op.tags, id).toEqual(["proxmox"]);
      expect(op.pathParams, `${id}: path parameters must match ${op.path}`).toEqual(templateParams(op.path));
      const tool = toolName(id);
      expect(
        tool.length >= 1 && tool.length <= 64 && tool.startsWith("proxmox_") && /^[A-Za-z0-9_-]+$/.test(tool),
        `${tool} is not a valid MCP tool name`,
      ).toBe(true);
    }
  });

  test("every operation has a CLI command that finds it", () => {
    const ops = operations(document());
    const ids = [...ops.keys()];
    for (const [id, op] of ops) {
      const words = commandWords(id);
      const fixed = words.length;
      words.push(...op.pathParams.map((p) => `<${p}>`));
      expect(find(ids, words), id).toEqual([id, fixed]);
      const dashed = ["proxmox", id.replace(/^(proxmox\.)+/, "").replaceAll("_", "-")];
      expect(find(ids, dashed), `${id} dashed`).toEqual([id, 2]);
    }
  });

  test("MCP hints follow the method", () => {
    for (const [id, op] of operations(document())) {
      expect(op.readOnly, `${id}: x-omz-read-only`).toBe(READ_ONLY_POSTS.includes(id));
      expect(op.destructive, `${id}: deletes are destructive by their method`).toBe(false);
    }
  });

  test("the router serves every operation and nothing undocumented", async () => {
    const state = testState([spec()]);
    // The module's router alone, as `(spec.routes)(state).oneshot(…)`: axum's fallback answers 404 with no body.
    const app = new Hono<OmzEnv>();
    app.onError(onError);
    app.use("*", async (c, next) => {
      c.set("actor", await state.authenticator()(state, c.req.raw.headers));
      await next();
    });
    app.route("/", spec().routes(state));
    app.notFound((c) => c.body(null, 404));
    const ops = operations(document());
    const documented = new Set([...ops.values()].map((op) => `${op.method} ${op.path}`));
    const paths = sorted([...ops.values()].map((op) => op.path));
    for (const path of paths) {
      for (const lower of METHODS) {
        const method = lower.toUpperCase();
        const response = await app.request(`http://localhost${filled(path)}`, { method });
        const body = await response.text();
        if (documented.has(`${method} ${path}`)) {
          expect(routed(response.status, body), `${method} ${path} has an operation id but no route: ${response.status}`).toBe(
            true,
          );
        } else {
          expect(routed(response.status, body), `${method} ${path} is served without an operation id: ${response.status}`).toBe(
            false,
          );
        }
      }
    }
  });

  const MCP_DOC = docs("agents/mcp.md");
  const CLI_DOC = docs("agents/cli.md");
  const MODULE_DOC = docs("modules/proxmox.md");

  test("the MCP page lists every operation, tool and command", () => {
    for (const [id, op] of operations(document())) {
      const row = MCP_DOC.split("\n").find((line) => line.startsWith("|") && line.includes(`\`${id}\``));
      expect(row, `${id} has no row in docs/agents/mcp.md`).toBeDefined();
      const line = row ?? "";
      expect(line.includes(`\`${toolName(id)}\``), `${id}: tool in ${line}`).toBe(true);
      const command = `omzero ${commandWords(id).join(" ")}`;
      expect(line.includes(command), `${id}: \`${command}\` in ${line}`).toBe(true);
      const short = op.path.startsWith(BASE) ? op.path.slice(BASE.length) : op.path;
      expect(line.includes(`${op.method} \`${short}\``), `${id}: route in ${line}`).toBe(true);
    }
  });

  test("the CLI examples cover every operation", () => {
    const ids = [...operations(document()).keys()];
    const named = new Set<string>();
    for (const doc of [CLI_DOC, MODULE_DOC]) {
      for (const raw of doc.split("\n")) {
        const line = raw.trim().replace(/^`+|`+$/g, "");
        if (!line.startsWith("omzero proxmox ")) continue;
        const found = find(ids, exampleWords(line));
        expect(found, `\`${line}\` names no operation`).not.toBeNull();
        if (found !== null) named.add(found[0]);
      }
    }
    const missing = ids.filter((id) => !named.has(id) && !STREAMS.includes(id));
    expect(missing, "no CLI example").toEqual([]);
  });
});
