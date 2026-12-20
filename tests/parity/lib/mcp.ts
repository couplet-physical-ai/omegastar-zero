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
import { SchemaComparator } from "./schema.ts";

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

export interface McpOptions {
  /** Versions normalized to <version> (golden/NORMALIZE.md rule 1): 0.2.5 and the server's. */
  versions: string[];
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
  const missing = gNames.filter((n) => !aNames.includes(n));
  const extra = aNames.filter((n) => !gNames.includes(n));
  for (const n of missing) push({ severity: "error", group: ["tools", n], field: "tool", message: "only in golden" });
  for (const n of extra) push({ severity: "error", group: ["tools", n], field: "tool", message: "only in actual" });
  const reference = golden.servedOrder ?? gNames;
  const gOrder = reference.filter((n) => aNames.includes(n));
  const aOrder = aNames.filter((n) => reference.includes(n));
  if (!deepEqual(gOrder, aOrder)) {
    const at = gOrder.findIndex((n, i) => aOrder[i] !== n);
    push({
      severity: "warning",
      group: ["tools"],
      field: "order",
      message: `tools/list order differs from position ${at}: golden ${gOrder.slice(at, at + 4).join(", ")} …, actual ${aOrder.slice(at, at + 4).join(", ")} …`,
    });
  }
  golden.tools.forEach((gt) => {
    const name = String(gt.name);
    const at = actual.tools.find((t) => t.name === name);
    if (!at) return;
    const tg = ["tools", name];
    const base = pointer("/tools", name);
    for (const key of new Set([...Object.keys(gt), ...Object.keys(at)])) {
      if (key === "name") continue;
      const ptr = pointer(base, key);
      if (key === "inputSchema" || key === "outputSchema") {
        const g = gt[key];
        const a = at[key];
        const diffs = new SchemaComparator(g ?? null, a ?? null).compare(g, "", a, "");
        for (const d of diffs) {
          push({
            severity: d.kind === "order" ? "warning" : "error",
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
  });
  section.stats = {
    tools: `${gNames.length} golden / ${aNames.length} actual`,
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
