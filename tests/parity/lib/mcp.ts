// MCP client (the SDK's streamable HTTP and stdio transports) and the comparison with golden/mcp-tools.json.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Protocol } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { parse } from "shell-quote";
import { z } from "zod";

import { asArray, asObject, deepEqual, isObject, pointer, type Json, type JsonObject } from "./json.ts";
import { request, type HttpOptions } from "./http.ts";
import { normalizeVersion } from "./normalize.ts";
import { newSection, type Finding, type Section } from "./report.ts";
import { SchemaComparator, type RawDiff } from "./schema.ts";

export const DEFAULT_PROTOCOL = "2025-06-18";

export interface McpCapture {
  transport: "http" | "stdio";
  initialize: JsonObject;
  tools: JsonObject[];
  /** Pages tools/list took. */
  pages: number;
}

function toolNames(list: JsonObject[]): string[] {
  return list.map((tool) => String(tool.name));
}

/** As in the golden capture (golden/NORMALIZE.md, "Requests"). */
const CLIENT_INFO = { name: "parity", version: "1" };

/** The /mcp endpoint for a base URL or the endpoint itself. */
export function mcpEndpoint(url: string): string {
  const u = new URL(url);
  if (!/\/mcp\/?$/.test(u.pathname)) u.pathname = `${u.pathname.replace(/\/+$/, "")}/mcp`;
  return u.toString();
}

/** Splits a command line into words with shell-quote; `$NAME` stays literal, operators, globs and comments are refused. */
export function shellWords(line: string): string[] {
  return parse(line, (name) => `$${name}`).map((entry) => {
    if (typeof entry === "string") return entry;
    const what = "comment" in entry ? `comment #${entry.comment}` : entry.op === "glob" ? `glob ${entry.pattern}` : `operator ${entry.op}`;
    throw new Error(`shell operators, globs and comments are not supported (quote them): ${what} in command: ${line}`);
  });
}

/** Leading NAME=value words become environment variables. */
export function commandAndEnv(line: string): { argv: string[]; env: Record<string, string> } {
  const words = shellWords(line);
  const env: Record<string, string> = {};
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) {
    const w = words.shift() as string;
    const eq = w.indexOf("=");
    env[w.slice(0, eq)] = w.slice(eq + 1);
  }
  if (words.length === 0) throw new Error(`no command in: ${line}`);
  return { argv: words, env };
}

/**
 * This client skips its own handshake because `Client.connect()` sends the newest protocolVersion.
 * It also validates responses strictly.
 * The checker must send the golden protocolVersion and inspect initialize and tools/list exactly as sent.
 */
class RawClient extends Client {
  override async connect(transport: Transport): Promise<void> {
    await Protocol.prototype.connect.call(this, transport);
  }
}

/** Any result object, untouched. */
const RAW = z.looseObject({});

async function capture(transport: Transport, kind: McpCapture["transport"], protocolVersion: string, timeoutSeconds: number, context: () => string): Promise<McpCapture> {
  const client = new RawClient(CLIENT_INFO);
  // Transport errors (a dropped answer that failed the SDK's envelope check, a refused GET stream) explain timeouts.
  const transportErrors: string[] = [];
  Object.assign(client, {
    onerror: (error: Error) => {
      if (transportErrors.length < 5) transportErrors.push(error.message.slice(0, 300));
    },
  });
  const call = async (method: string, params: JsonObject): Promise<JsonObject> => {
    try {
      return (await client.request({ method, params }, RAW, { timeout: timeoutSeconds * 1000 })) as JsonObject;
    } catch (error) {
      const status = error instanceof StreamableHTTPError && error.code !== undefined && error.code > 0 ? `HTTP ${error.code}: ` : "";
      const seen = transportErrors.filter((e) => !(error as Error).message.includes(e));
      throw new Error(`${method}: ${status}${(error as Error).message}${seen.length > 0 ? `; transport: ${seen.join("; ")}` : ""}${context()}`, { cause: error });
    }
  };
  try {
    try {
      await client.connect(transport);
    } catch (error) {
      throw new Error(`cannot start: ${(error as Error).message}${context()}`, { cause: error });
    }
    const initialize = await call("initialize", { protocolVersion, capabilities: {}, clientInfo: CLIENT_INFO });
    const negotiated = typeof initialize.protocolVersion === "string" ? initialize.protocolVersion : protocolVersion;
    transport.setProtocolVersion?.(negotiated);
    await client.notification({ method: "notifications/initialized" });
    const tools: JsonObject[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const result = await call("tools/list", cursor !== undefined ? { cursor } : {});
      pages++;
      tools.push(...asArray(result.tools).filter(isObject));
      cursor = typeof result.nextCursor === "string" && result.nextCursor !== "" ? result.nextCursor : undefined;
      if (pages > 1000) throw new Error("tools/list: more than 1000 pages");
    } while (cursor !== undefined);
    return { transport: kind, initialize, tools, pages };
  } finally {
    await client.close();
  }
}

export function captureHttp(url: string, http: HttpOptions, protocolVersion: string): Promise<McpCapture> {
  const endpoint = mcpEndpoint(url);
  // The checker's own request(): Authorization from the token, self-signed TLS, fingerprint pinning, the timeout.
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), { fetch: (u, init) => request(String(u), init ?? {}, http) });
  return capture(transport, "http", protocolVersion, http.timeoutSeconds, () => "");
}

export function captureStdio(commandLine: string, extraEnv: Record<string, string>, timeoutSeconds: number, protocolVersion: string): Promise<McpCapture> {
  const { argv, env } = commandAndEnv(commandLine);
  const [command, ...args] = argv as [string, ...string[]];
  // The SDK passes only a few variables (HOME, PATH, …) unless `env` is given: the full environment, as a shell would.
  const transport = new StdioClientTransport({ command, args, env: { ...process.env, ...extraEnv, ...env } as Record<string, string>, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 8192) stderr += chunk.toString("utf8");
  });
  const context = () => (stderr.trim() !== "" ? `; stderr: ${stderr.trim().slice(0, 500)}` : "");
  return capture(transport, "stdio", protocolVersion, timeoutSeconds, context);
}


/** The golden capture for a transport: golden[key] when present, else the document itself. */
export interface GoldenMcp {
  initialize: JsonObject;
  /** Sorted by name in the golden file. */
  tools: JsonObject[];
  key: string;
  /** The order v0.2.5 served the tools in (golden `served_order`), when recorded. */
  servedOrder?: string[];
}

export function goldenCapture(doc: Json, key: string): GoldenMcp | undefined {
  const root = asObject(doc);
  const served = Array.isArray(root.served_order) ? root.served_order.map(String) : undefined;
  const pick = (k: string): GoldenMcp | undefined => {
    const part = asObject(root[k]);
    return isObject(part.initialize)
      ? { initialize: part.initialize, tools: asArray(part.tools).filter(isObject), key: k, ...(served ? { servedOrder: served } : {}) }
      : undefined;
  };
  const exact = pick(key);
  if (exact) return exact;
  if (key === "stdio" || (key === "http_member" && root.http_member_identical === true)) {
    // stdio forwards to /mcp; a member gets the admin's list when http_member_identical is true.
    const http = pick("http");
    if (http) return { ...http, key: `http (as ${key})` };
  }
  if (isObject(root.initialize)) return { initialize: root.initialize, tools: asArray(root.tools).filter(isObject), key: "(root)" };
  return undefined;
}

/**
 * Tools and tool input properties a release adds on purpose: the "mcp_tools" key of golden/added-<release>.json.
 * Only these are accepted on top of v0.2.5, by name and at the position the server serves them.
 */
export interface AddedTools {
  /** Every added tool in served order, with the tool served just before it (`null`: the first). */
  tools: { name: string; after: string | null }[];
  /** Added input properties of v0.2.5 tools: JSON pointers into the tool, by tool name. */
  properties: Record<string, string[]>;
}

/** The `properties` member of the "mcp_tools" key: tool name → JSON pointers of its added input properties. */
export const ADDED_PROPERTIES = z.record(z.string().min(1), z.array(z.string().regex(/^\/inputSchema\/(?:.+\/)?properties\/[^/]+$/)).min(1));

const ADDED_TOOLS = z.strictObject({
  tools: z.array(z.strictObject({ name: z.string().min(1), after: z.string().min(1).nullable() })),
  properties: ADDED_PROPERTIES,
});

/**
 * The differences between a v0.2.5 tool's `key` schema (inputSchema or outputSchema) and the served one,
 * with the named added properties split out. Such a property is absent from v0.2.5's schema as a whole, at exactly
 * the named place (`named` holds pointers into the tool, e.g. /inputSchema/properties/body/properties/x). `accepted`
 * carries the named pointer each one matched; its goldenAt/actualAt are the physical places in the two schemas.
 * The --mcp check and the frames check (frame 3, tools/list) both use this, so a named property means the same
 * in both.
 */
export function namedSchemaDiffs(key: string, g: Json | undefined, a: Json | undefined, named: readonly string[]): { accepted: (RawDiff & { named: string })[]; others: RawDiff[] } {
  const accepted: (RawDiff & { named: string })[] = [];
  const others: RawDiff[] = [];
  for (const d of new SchemaComparator(g ?? null, a ?? null).compare(g, "", a, "")) {
    const rel = `/${key}${d.rel}`;
    if (d.absent === "golden" && d.kind === "error" && named.includes(rel)) accepted.push({ ...d, named: rel });
    else others.push(d);
  }
  return { accepted, others };
}

/** The "mcp_tools" key of an added-<release>.json document; `undefined` when it has none. */
export function addedTools(doc: Json, label: string): AddedTools | undefined {
  const part = asObject(doc).mcp_tools;
  if (part === undefined) return undefined;
  const parsed = ADDED_TOOLS.safeParse(part);
  if (!parsed.success) throw new Error(`${label} mcp_tools: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * The tools/list a server with the additions serves: `served` (v0.2.5's order) with each added tool right
 * after the tool its `after` names. Problems with the list itself come back as `problems`. They are an added name
 * v0.2.5 has, a name listed twice, an `after` that names no tool served before it, and properties of a tool v0.2.5
 * has not.
 */
export function withAdditions(served: string[], added: AddedTools): { order: string[]; problems: string[] } {
  const order = [...served];
  const problems: string[] = [];
  for (const tool of added.tools) {
    if (order.includes(tool.name)) {
      problems.push(`${tool.name}: ${served.includes(tool.name) ? "a v0.2.5 tool" : "listed twice"}`);
      continue;
    }
    const at = tool.after === null ? 0 : order.indexOf(tool.after) + 1;
    if (at === 0 && tool.after !== null) {
      problems.push(`${tool.name}: after ${tool.after}, which is no tool listed before it`);
      continue;
    }
    order.splice(at, 0, tool.name);
  }
  for (const name of Object.keys(added.properties)) {
    if (!served.includes(name)) problems.push(`properties of ${name}: not a v0.2.5 tool`);
  }
  return { order, problems };
}

export interface McpOptions {
  /** Versions normalized to <version> (golden/NORMALIZE.md rule 1): 0.2.5 and the server's. */
  versions: string[];
  /** Named additions; anything else that differs from v0.2.5 is an error. */
  added?: AddedTools;
}

export function compareMcp(
  golden: { initialize: JsonObject; tools: JsonObject[]; servedOrder?: string[] },
  actual: McpCapture,
  options: McpOptions,
  section: Section,
): void {
  const push = (f: Finding) => section.findings.push(f);
  // initialize
  const gi = golden.initialize;
  const ai = actual.initialize;
  const group = ["initialize"];
  for (const key of new Set([...Object.keys(gi), ...Object.keys(ai)])) {
    const ptr = pointer("/initialize", key);
    if (key === "serverInfo") {
      const gs = asObject(gi.serverInfo);
      const as = asObject(ai.serverInfo);
      for (const k of new Set([...Object.keys(gs), ...Object.keys(as)])) {
        let gv = gs[k];
        let av = as[k];
        if (k === "version" && typeof gv === "string" && typeof av === "string") {
          // The server's own version (what its /healthz reports) becomes <version>; any release-shaped
          // version counts as the server's own, since this check does not ask /healthz.
          const versions = [...options.versions, ...[av].filter((v) => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v))];
          gv = normalizeVersion(gv, { versions });
          av = normalizeVersion(av, { versions });
        }
        if (!deepEqual(gv, av)) push(valueFinding("error", group, `serverInfo.${k}`, pointer(ptr, k), gv, av));
      }
      continue;
    }
    if (key === "capabilities" && isObject(gi[key]) && isObject(ai[key])) {
      const gc = asObject(gi[key]);
      const ac = asObject(ai[key]);
      for (const k of new Set([...Object.keys(gc), ...Object.keys(ac)])) {
        if (!deepEqual(gc[k], ac[k])) push(valueFinding("error", group, `capabilities.${k}`, pointer(ptr, k), gc[k], ac[k]));
      }
      continue;
    }
    if (!deepEqual(gi[key], ai[key])) push(valueFinding("error", group, key, ptr, gi[key], ai[key]));
  }
  // tools
  const gNames = toolNames(golden.tools);
  const aNames = toolNames(actual.tools);
  for (const [label, list] of [
    ["golden", gNames],
    ["actual", aNames],
  ] as const) {
    const dupes = list.filter((n, i) => list.indexOf(n) !== i);
    if (dupes.length > 0) push({ severity: "error", group: ["tools"], field: "names", message: `duplicate tool names in ${label}: ${[...new Set(dupes)].join(", ")}` });
  }
  const added = options.added ?? { tools: [], properties: {} };
  const reference = golden.servedOrder ?? gNames;
  for (const problem of withAdditions(reference, added).problems) push({ severity: "error", group: ["tools"], field: "added", message: `named additions: ${problem}` });
  const addedNames = added.tools.map((t) => t.name);
  const missing = gNames.filter((n) => !aNames.includes(n));
  const extra = aNames.filter((n) => !gNames.includes(n) && !addedNames.includes(n));
  for (const n of missing) push({ severity: "error", group: ["tools", n], field: "tool", message: "only in golden" });
  for (const n of extra) push({ severity: "error", group: ["tools", n], field: "tool", message: "only in actual" });
  for (const n of addedNames.filter((name) => !gNames.includes(name) && !aNames.includes(name))) {
    push({ severity: "error", group: ["tools", n], field: "tool", message: "named addition not served" });
  }
  // v0.2.5's tools keep their order (an error: tools/list is BEHAVIOUR, order included).
  const gOrder = reference.filter((n) => aNames.includes(n));
  const aOrder = aNames.filter((n) => reference.includes(n));
  if (!deepEqual(gOrder, aOrder)) {
    const at = gOrder.findIndex((n, i) => aOrder[i] !== n);
    push({
      severity: "error",
      group: ["tools"],
      field: "order",
      message: `tools/list order differs from position ${at}: golden ${gOrder.slice(at, at + 4).join(", ")} …, actual ${aOrder.slice(at, at + 4).join(", ")} …`,
    });
  }
  // Each named addition sits right after the tool its `after` names.
  for (const tool of added.tools) {
    const i = aNames.indexOf(tool.name);
    if (i < 0 || gNames.includes(tool.name)) continue;
    const before = i === 0 ? null : (aNames[i - 1] ?? null);
    if (before !== tool.after) {
      push({
        severity: "error",
        group: ["tools", tool.name],
        field: "position",
        message: `named addition served after ${before ?? "(the start)"}, named after ${tool.after ?? "(the start)"}`,
      });
    }
  }
  golden.tools.forEach((gt) => {
    const name = String(gt.name);
    const at = actual.tools.find((t) => t.name === name);
    if (!at) return;
    const tg = ["tools", name];
    const base = pointer("/tools", name);
    const named = added.properties[name] ?? [];
    const seen = new Set<string>();
    for (const key of new Set([...Object.keys(gt), ...Object.keys(at)])) {
      if (key === "name") continue;
      const ptr = pointer(base, key);
      if (key === "inputSchema" || key === "outputSchema") {
        const { accepted, others } = namedSchemaDiffs(key, gt[key], at[key], named);
        for (const d of accepted) seen.add(d.named);
        for (const d of others) {
          push({
            // v0.2.5's tools stay byte for byte, so values in another order are errors too.
            severity: "error",
            group: tg,
            field: `${key}${d.rel}`,
            pointer: ptr + d.rel,
            ...(d.message !== undefined ? { message: d.message } : {}),
            ...(d.golden !== undefined ? { golden: d.golden } : {}),
            ...(d.actual !== undefined ? { actual: d.actual } : {}),
            ...(d.absent !== undefined ? { absent: d.absent } : {}),
          });
        }
        continue;
      }
      if (key === "annotations" && isObject(gt[key]) && isObject(at[key])) {
        const ga = asObject(gt[key]);
        const aa = asObject(at[key]);
        for (const k of new Set([...Object.keys(ga), ...Object.keys(aa)])) {
          if (!deepEqual(ga[k], aa[k])) push(valueFinding("error", tg, `annotations.${k}`, pointer(ptr, k), ga[k], aa[k]));
        }
        continue;
      }
      if (!deepEqual(gt[key], at[key])) push(valueFinding("error", tg, key, ptr, gt[key], at[key]));
    }
    for (const rel of named.filter((p) => !seen.has(p))) {
      push({ severity: "error", group: tg, field: rel.slice(1), pointer: base + rel, message: "named added property not served" });
    }
  });
  section.stats = {
    tools: `${gNames.length} golden / ${aNames.length} actual`,
    ...(options.added !== undefined ? { "named additions": `${addedNames.length} tools, ${Object.values(added.properties).flat().length} input properties` } : {}),
    "tools/list pages": actual.pages,
    protocolVersion: String(ai.protocolVersion ?? "(none)"),
  };
}

function valueFinding(severity: Finding["severity"], group: string[], field: string, ptr: string, g: Json | undefined, a: Json | undefined): Finding {
  return {
    severity,
    group,
    field,
    pointer: ptr,
    ...(g === undefined ? { absent: "golden" as const } : { golden: g }),
    ...(a === undefined ? { absent: "actual" as const } : { actual: a }),
  };
}

export function mcpSection(title: string): Section {
  return newSection("mcp", title);
}
