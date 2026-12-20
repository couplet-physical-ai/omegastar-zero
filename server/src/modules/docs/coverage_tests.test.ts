// Every Docs route is agent-operable. Its operation id gives it an MCP tool on `/mcp` and a command in `omzero`.
// The operation table below is the whole Docs API.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { AppState, Config, type OmzEnv, onError, setupAuthenticator } from "../../core/index.ts";
import { spec } from "./index.ts";

const BASE = "/api/v1/docs";

/** Method, path under [`BASE`], operation id. */
const TABLE: readonly (readonly [string, string, string])[] = [
  ["GET", "/me", "docs.me_get"],
  ["GET", "/spaces", "docs.spaces_list"],
  ["POST", "/spaces", "docs.space_create"],
  ["GET", "/spaces/{key}", "docs.space_get"],
  ["PATCH", "/spaces/{key}", "docs.space_update"],
  ["DELETE", "/spaces/{key}", "docs.space_delete"],
  ["POST", "/spaces/{key}/restore", "docs.space_restore"],
  ["GET", "/spaces/{key}/tree", "docs.page_list"],
  ["PUT", "/spaces/{key}/star", "docs.space_star"],
  ["DELETE", "/spaces/{key}/star", "docs.space_unstar"],
  ["PUT", "/pages/{id}/star", "docs.favorite_add"],
  ["DELETE", "/pages/{id}/star", "docs.favorite_remove"],
  ["GET", "/starred", "docs.favorites_list"],
  ["GET", "/recent", "docs.recent_list"],
  ["GET", "/pages/{id}", "docs.page_get"],
  ["GET", "/pages/{id}/children", "docs.page_children"],
  ["GET", "/pages/{id}/descendants", "docs.page_descendants"],
  ["GET", "/pages/{id}/ancestors", "docs.page_ancestors"],
  ["GET", "/pages/{id}/backlinks", "docs.page_backlinks"],
  ["GET", "/pages/{id}/export", "docs.page_export"],
  ["GET", "/pages/{id}/state", "docs.page_state"],
  ["POST", "/pages", "docs.page_create"],
  ["PATCH", "/pages/{id}", "docs.page_update"],
  ["PUT", "/pages/{id}/content", "docs.page_content_put"],
  ["POST", "/pages/{id}/ops", "docs.page_ops"],
  ["POST", "/pages/{id}/move", "docs.page_move"],
  ["POST", "/pages/{id}/copy", "docs.page_copy"],
  ["DELETE", "/pages/{id}", "docs.page_trash"],
  ["POST", "/pages/{id}/restore", "docs.trash_restore"],
  ["DELETE", "/pages/{id}/forever", "docs.trash_purge"],
  ["GET", "/trash", "docs.trash_list"],
  ["GET", "/spaces/{key}/access", "docs.space_access_get"],
  ["PUT", "/spaces/{key}/access", "docs.space_access_update"],
  ["GET", "/pages/{id}/access", "docs.page_access_get"],
  ["PUT", "/pages/{id}/access", "docs.page_access_update"],
  ["GET", "/principals", "docs.principals_list"],
  ["POST", "/pages/{id}/access-requests", "docs.access_request_create"],
  ["DELETE", "/pages/{id}/access-requests", "docs.access_request_withdraw"],
  ["GET", "/access-requests", "docs.access_requests_list"],
  ["POST", "/access-requests/{id}/grant", "docs.access_request_grant"],
  ["POST", "/access-requests/{id}/deny", "docs.access_request_deny"],
  ["GET", "/pages/{id}/comments", "docs.comments_list"],
  ["POST", "/pages/{id}/comments", "docs.comment_create"],
  ["PATCH", "/comments/{id}", "docs.comment_update"],
  ["DELETE", "/comments/{id}", "docs.comment_delete"],
  ["POST", "/comments/{id}/resolve", "docs.comment_resolve"],
  ["POST", "/comments/{id}/reopen", "docs.comment_reopen"],
  ["PUT", "/reactions", "docs.reaction_add"],
  ["DELETE", "/reactions", "docs.reaction_remove"],
  ["GET", "/pages/{id}/versions", "docs.revisions_list"],
  ["POST", "/pages/{id}/versions", "docs.revision_create"],
  ["DELETE", "/pages/{id}/versions/{n}/label", "docs.revision_unname"],
  ["GET", "/pages/{id}/versions/{n}", "docs.revision_get"],
  ["GET", "/pages/{id}/versions/{n}/diff", "docs.revision_diff"],
  ["POST", "/pages/{id}/versions/{n}/restore", "docs.revision_restore"],
  ["GET", "/search", "docs.search"],
  ["GET", "/search/quick", "docs.quick_find"],
  ["GET", "/resolve", "docs.resolve"],
  ["GET", "/labels", "docs.labels_list"],
  ["GET", "/labels/{name}/pages", "docs.label_pages"],
  ["POST", "/pages/{id}/labels", "docs.page_labels_add"],
  ["PUT", "/pages/{id}/labels", "docs.page_labels_set"],
  ["DELETE", "/pages/{id}/labels/{name}", "docs.page_label_remove"],
  ["PUT", "/pages/{id}/watch", "docs.page_watch"],
  ["DELETE", "/pages/{id}/watch", "docs.page_unwatch"],
  ["PUT", "/spaces/{key}/watch", "docs.space_watch"],
  ["DELETE", "/spaces/{key}/watch", "docs.space_unwatch"],
  ["GET", "/pages/{id}/attachments", "docs.attachments_list"],
  ["POST", "/pages/{id}/attachments", "docs.attachment_upload"],
  ["GET", "/attachments/{id}/content", "docs.attachment_get"],
  ["DELETE", "/attachments/{id}", "docs.attachment_delete"],
  ["GET", "/pages/{id}/files/{blob_id}", "docs.file_get"],
  ["GET", "/templates", "docs.templates_list"],
  ["POST", "/templates", "docs.template_create"],
  ["GET", "/templates/{id}", "docs.template_get"],
  ["PATCH", "/templates/{id}", "docs.template_update"],
  ["DELETE", "/templates/{id}", "docs.template_delete"],
  ["POST", "/templates/{id}/use", "docs.template_use"],
  ["GET", "/unfurl", "docs.unfurl"],
  ["POST", "/unfurl/batch", "docs.unfurl_batch"],
  ["POST", "/unfurl/sign", "docs.unfurl_sign"],
  ["GET", "/unfurl/image", "docs.unfurl_image"],
  ["GET", "/events", "docs.events"],
  ["GET", "/admin/health", "docs.health"],
];

/**
 * Routes served on purpose without an operation id, so neither MCP nor the CLI sees them.
 * They are the live WebSocket, the quick-find alias, the v0.1 attachment links and the `PUT` that answers 405.
 */
const NOT_TOOLS: readonly (readonly [string, string])[] = [
  ["GET", "/pages/{id}/live"],
  ["GET", "/quick"],
  ["GET", "/attachments/{id}"],
  ["PUT", "/pages/{id}"],
];

/** The `POST`s that only read, flagged `x-omz-read-only`. */
const READ_ONLY_POSTS: readonly string[] = ["docs.unfurl_batch", "docs.unfurl_sign"];

/** `POST` and `PUT` operations that overwrite or delete, so MCP clients ask before running them. */
const DESTRUCTIVE: readonly string[] = [
  "docs.page_content_put",
  "docs.page_ops",
  "docs.revision_restore",
  "docs.page_access_update",
  "docs.space_access_update",
  "docs.page_labels_set",
  "docs.space_delete",
  "docs.trash_purge",
];

const METHODS = ["get", "put", "post", "delete", "patch"] as const;

interface Op {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  /** Sorted, as the Rust `BTreeSet`. */
  pathParams: string[];
  destructive: boolean;
  readOnly: boolean;
}

// oxlint-disable-next-line typescript/no-explicit-any
type Any = any;

function document(): Any {
  return JSON.parse(JSON.stringify(spec().openapi()));
}

/** Byte-wise ordering, as Rust's `String` `Ord`. `BTreeMap` and `BTreeSet` use the same order. */
function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function sortedSet(items: Iterable<string>): string[] {
  return [...new Set(items)].toSorted(byBytes);
}

/** The operations the way omz-mcp and the CLI read them: every method with an `operationId`. */
function operations(doc: Any): Map<string, Op> {
  const found = new Map<string, Op>();
  const paths = doc.paths as Record<string, Any>;
  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (op === undefined || op === null) continue;
      const id = op.operationId;
      if (typeof id !== "string") continue;
      const text = (field: string): string => (typeof op[field] === "string" ? op[field] : "");
      const params = [
        ...(Array.isArray(item.parameters) ? item.parameters : []),
        ...(Array.isArray(op.parameters) ? op.parameters : []),
      ]
        .filter((p: Any) => p.in === "path")
        .filter((p: Any) => typeof p.name === "string")
        .map((p: Any) => p.name as string);
      const previous = found.get(id);
      found.set(id, {
        method: method.toUpperCase(),
        path,
        summary: text("summary"),
        description: text("description"),
        tags: (Array.isArray(op.tags) ? op.tags : []).filter((t: Any) => typeof t === "string"),
        pathParams: sortedSet(params),
        destructive: op["x-omz-destructive"] === true,
        readOnly: op["x-omz-read-only"] === true,
      });
      expect(previous, `${id} is used twice`).toBeUndefined();
    }
  }
  return new Map([...found.entries()].toSorted(([a], [b]) => byBytes(a, b)));
}

function templateParams(path: string): string[] {
  return sortedSet(
    path
      .split("/")
      .filter((seg) => seg.startsWith("{") && seg.endsWith("}") && seg.length >= 2)
      .map((seg) => seg.slice(1, -1)),
  );
}

/** The MCP tool name omz-mcp gives an operation. */
function toolName(id: string): string {
  return id.replaceAll(".", "_");
}

/** The command words `omzero` prints for an operation. */
function commandWords(id: string): string[] {
  return id
    .replace(/[._]/g, " ")
    .split(/\s+/)
    .filter((w) => w !== "");
}

function normalize(text: string): string {
  return text.replace(/[_-]/g, ".").replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The operation `omzero` runs for `words`: the longest leading run that names an operation id. */
function find(ids: readonly string[], words: readonly string[]): [string, number] | null {
  for (let n = words.length; n >= 1; n--) {
    const name = normalize(words.slice(0, n).join("."));
    const id = ids.find((candidate) => normalize(candidate) === name);
    if (id !== undefined) return [id, n];
  }
  return null;
}

function key(...parts: string[]): string {
  return JSON.stringify(parts);
}

describe("coverage", () => {
  test("the operations are exactly the table", () => {
    const ops = operations(document());
    const listed = new Set(TABLE.map(([m, p, id]) => key(m, `${BASE}${p}`, id)));
    const served = new Set([...ops].map(([id, op]) => key(op.method, op.path, id)));
    const missing = [...listed].filter((x) => !served.has(x)).toSorted(byBytes);
    const extra = [...served].filter((x) => !listed.has(x)).toSorted(byBytes);
    expect(
      missing.length === 0 && extra.length === 0,
      `missing ${JSON.stringify(missing)}, not in the table ${JSON.stringify(extra)}`,
    ).toBe(true);
    expect(TABLE.length).toBe(84);
  });

  test("every operation explains itself to an agent", () => {
    for (const [id, op] of operations(document())) {
      expect(op.summary.trim() !== "", `${id}: no summary`).toBe(true);
      expect(
        [...op.description].length >= 80,
        `${id}: description under 80 characters: ${op.description}`,
      ).toBe(true);
      expect(op.tags, id).toEqual(["docs"]);
      expect(op.pathParams, `${id}: path parameters must match ${op.path}`).toEqual(templateParams(op.path));
    }
  });

  test("every operation has a valid unique mcp tool", () => {
    const ops = operations(document());
    const tools = new Set<string>();
    for (const id of ops.keys()) {
      const tool = toolName(id);
      expect(tool.startsWith("docs_"), tool).toBe(true);
      const bytes = Buffer.byteLength(tool, "utf8");
      expect(bytes >= 1 && bytes <= 64 && /^[A-Za-z0-9_-]*$/.test(tool), `${tool} is not a valid MCP tool name`).toBe(
        true,
      );
      expect(tools.has(tool), `${tool} twice`).toBe(false);
      tools.add(tool);
    }
    expect(tools.size).toBe(TABLE.length);
  });

  test("every operation has a cli command that finds it", () => {
    const ops = operations(document());
    const ids = [...ops.keys()];
    for (const [id, op] of ops) {
      const words = commandWords(id);
      const fixed = words.length;
      words.push(...op.pathParams.map((p) => `<${p}>`));
      expect(find(ids, words), id).toEqual([id, fixed]);
      const dashed = ["docs", (id.startsWith("docs.") ? id.slice("docs.".length) : id).replaceAll("_", "-")];
      expect(find(ids, dashed), `${id} dashed`).toEqual([id, 2]);
    }
  });

  test("mcp hints follow the method and the destructive list", () => {
    const ops = operations(document());
    for (const [id, op] of ops) {
      expect(op.readOnly, `${id}: x-omz-read-only`).toBe(READ_ONLY_POSTS.includes(id));
      expect(op.destructive, `${id}: x-omz-destructive`).toBe(DESTRUCTIVE.includes(id));
    }
    for (const id of DESTRUCTIVE) {
      const op = ops.get(id);
      if (op === undefined) throw new Error(`${id} missing`);
      expect(op.method, id).not.toBe("GET");
    }
  });

  test("the router serves every operation and nothing undocumented", async () => {
    const state = AppState.new(Config.default(), [spec()], setupAuthenticator);
    const router = moduleRouter(state);
    const ops = operations(document());
    const documented = new Set([...ops.values()].map((op) => key(op.method, op.path)));
    const exempt = new Set(NOT_TOOLS.map(([m, p]) => key(m, `${BASE}${p}`)));
    const paths = sortedSet(
      [...documented, ...exempt].map((k) => (JSON.parse(k) as [string, string])[1]),
    );
    for (const path of paths) {
      for (const lower of METHODS) {
        const method = lower.toUpperCase();
        const k = key(method, path);
        const [code, body] = await status(router, method, path);
        if (documented.has(k)) {
          expect(routed(code, body), `${method} ${path} has an operation id but no route: ${code}`).toBe(true);
        } else if (exempt.has(k)) {
          expect(routed(code, body), `${method} ${path} should still be served: ${code}`).toBe(true);
        } else {
          expect(
            routed(code, body),
            `${method} ${path} is served without an operation id, so agents cannot reach it: ${code}`,
          ).toBe(false);
        }
      }
    }
  }, 60_000);

  test("a raw put on a page points at the content operation", async () => {
    const state = AppState.new(Config.default(), [spec()], setupAuthenticator);
    const router = moduleRouter(state);
    const [code, body] = await status(router, "PUT", `${BASE}/pages/{id}`);
    expect(code).toBe(405);
    expect(new TextDecoder().decode(body)).toContain("docs.page_content_put");
  });

  test("the mcp page lists every operation tool and command", () => {
    for (const [id, op] of operations(document())) {
      const row = MCP_DOC.split("\n").find((line) => line.startsWith("|") && line.includes(`\`${id}\``));
      if (row === undefined) throw new Error(`${id} has no row in docs/agents/mcp.md`);
      expect(row.includes(`\`${toolName(id)}\``), `${id}: tool in ${row}`).toBe(true);
      const command = `omzero ${commandWords(id).join(" ")}`;
      expect(row.includes(command), `${id}: \`${command}\` in ${row}`).toBe(true);
      const short = trimStartMatches(op.path, BASE);
      expect(row.includes(`${op.method} \`${short}\``), `${id}: route in ${row}`).toBe(true);
    }
  });

  test("the cli examples name real operations", () => {
    const ids = [...operations(document()).keys()];
    const examples = CLI_DOC.split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("omzero docs "));
    expect(examples.length >= 9, "the Docs section keeps the worked examples").toBe(true);
    for (const line of examples) {
      const words = exampleWords(line);
      expect(find(ids, words) !== null, `\`${line}\` names no operation`).toBe(true);
    }
  });
});

function filled(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      switch (seg) {
        case "{id}":
        case "{blob_id}":
          return "00000000-0000-7000-8000-000000000000";
        case "{n}":
          return "1";
        case "{key}":
          return "ENG";
        case "{name}":
          return "release";
        default:
          return seg;
      }
    })
    .join("/");
}

/**
 * The module's routes answered as a bare axum `Router` answers them.
 * A handler's error renders its own response through core's `onError`.
 * A path or method the router does not have is 404 with an empty body, as axum's default fallback gives.
 */
function moduleRouter(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.notFound((c) => c.body(null, 404));
  app.route("/", spec().routes(state));
  return app;
}

async function status(router: Hono<OmzEnv>, method: string, path: string): Promise<[number, Uint8Array]> {
  const response = await router.request(filled(path), { method });
  const code = response.status;
  const body = new Uint8Array(await response.arrayBuffer());
  return [code, body];
}

/**
 * A route the router does not have answers 404 or 405 with an empty body; a handler that refuses
 * says why in its body.
 */
function routed(code: number, body: Uint8Array): boolean {
  return !(code === 404 || code === 405) || body.length !== 0;
}

/** Rust `str::trim_start_matches`: strips every leading repeat of `prefix`. */
function trimStartMatches(text: string, prefix: string): string {
  if (prefix === "") return text;
  let rest = text;
  while (rest.startsWith(prefix)) rest = rest.slice(prefix.length);
  return rest;
}

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const MCP_DOC = readFileSync(join(REPO, "docs", "agents", "mcp.md"), "utf8");
const CLI_DOC = readFileSync(join(REPO, "docs", "agents", "cli.md"), "utf8");

/** Words of a `omzero docs …` line, without the quoted body or the trailing comment. */
function exampleWords(line: string): string[] {
  const head = line.split("  #")[0] ?? "";
  const words = head.split(/\s+/).filter((w) => w !== "").slice(1);
  const kept: string[] = [];
  for (const w of words) {
    if (w.startsWith("--") || w.startsWith("'")) break;
    kept.push(w);
  }
  return kept;
}
