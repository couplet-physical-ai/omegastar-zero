// Replays golden JSON-RPC frames through `omzero mcp` over stdio and `POST /mcp` over HTTP.
// Compare replies with the v0.2.5 answers in golden/mcp-frames/.
// The golden format is documented in its README.md.
// Compare numbers as JSON text with lossless-json.
// Ignore object-key order.
//
// This replay checks the wire contract below the MCP SDK.
//
// SDK transports parse and re-serialize each message.
// They validate the zod envelope and may change key order or number text.
// They also drop frames they reject.
//
// Those changes hide exact input bytes and raw replies from the checker.
// Raw cases include ids `1.0` and `9007199254740993`, replies without a newline, CR, and invalid UTF-8.
//
// This code handles byte details only.
// It delegates JSON to lossless-json and event streams to eventsource-parser.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { unescape as unescapeToken } from "@swaggerexpert/json-pointer";
import { createParser } from "eventsource-parser";
import { isLosslessNumber, parse as losslessParse, stringify as losslessStringify, type LosslessNumber } from "lossless-json";

import { ADDED_FILE } from "./added.ts";
import { fillFixtureBytes, fillFixtures, fixtureNames, fixturePairs, fixtureProblem, FIXTURES_FILE, type FixtureResult } from "./fixtures.ts";
import { request, type HttpOptions } from "./http.ts";
import { at, type Json } from "./json.ts";
import { ADDED_PROPERTIES, commandAndEnv, mcpEndpoint, namedSchemaDiffs, withAdditions } from "./mcp.ts";
import { fingerprintForms } from "./normalize.ts";
import { insertProperties, propertyPointer } from "./properties.ts";
import { newSection, type Finding, type Section } from "./report.ts";

// Lossless JSON values

export type LValue = null | boolean | string | LosslessNumber | LValue[] | LObject;
export type LObject = { [key: string]: LValue };

export function isLObject(v: unknown): v is LObject {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !isLosslessNumber(v);
}

/** Parses JSON keeping every number as its text; a repeated key keeps the last value, as serde_json does. */
export function parseLossless(text: string): LValue {
  return losslessParse(text, null, { onDuplicateKey: ({ newValue }) => newValue }) as LValue;
}

export function tryParse(text: string): { ok: true; value: LValue } | { ok: false } {
  try {
    return { ok: true, value: parseLossless(text) };
  } catch {
    return { ok: false };
  }
}

function sortKeys(v: LValue): LValue {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isLObject(v)) {
    const out: LObject = {};
    for (const k of Object.keys(v).toSorted()) out[k] = sortKeys(v[k] as LValue);
    return out;
  }
  return v;
}

/** Compact JSON with sorted keys and numbers as they were written. */
export function canonical(v: LValue): string {
  return losslessStringify(sortKeys(v)) ?? "null";
}

/** Compact JSON in the value's own key order. */
export function compact(v: LValue): string {
  return losslessStringify(v) ?? "null";
}

function kindOf(v: LValue | undefined): string {
  if (v === undefined) return "absent";
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (isLosslessNumber(v)) return "number";
  if (isLObject(v)) return "object";
  return typeof v;
}

/** A JSON-RPC id as exact JSON text: `0`, `15.5`, `1.0`, `"s13"`, `null`; "(none)" when there is no id. */
export function idText(message: LValue | undefined): string {
  if (!isLObject(message) || !("id" in message)) return "(none)";
  return compact(message.id as LValue);
}

/** The ids of the requests in a frame (members of a batch included). */
export function requestIds(sent: string): string[] {
  const parsed = tryParse(sent);
  if (!parsed.ok) return [];
  const list = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
  return list.filter((m) => isLObject(m) && "id" in m).map((m) => idText(m));
}

// Golden format (golden/mcp-frames/README.md)

export type BodyKind = "empty" | "json-rpc" | "json-rpc-batch" | "json" | "sse" | "text";

export interface StdioFrame {
  n: number;
  /** The line as text without its newline; sent_base64 instead when it is not UTF-8. */
  sent?: string;
  sent_base64?: string;
  /** false on a last line that has no newline. */
  eol?: false;
  /** Reply lines, normalized. */
  replies: string[];
}

export interface HttpFrame {
  n: number;
  method: string;
  headers: Record<string, string>;
  sent?: string;
  sent_base64?: string;
  /** JSON-RPC messages of the answer, normalized. */
  replies: string[];
  http: {
    status: number;
    /** The media type without parameters, lower case; null when there is no Content-Type. */
    content_type: string | null;
    body_kind: BodyKind;
    /** The normalized body when it is not JSON-RPC (an error body, plain text). */
    body?: string;
    /** Set when the answer carried an Mcp-Session-Id header. */
    session_id?: true;
  };
}

interface ScenarioBase {
  id: string;
  about: string;
  /** "server": needs <url> and the placeholders below; "none": runs anywhere. */
  needs: "server" | "none";
}

export interface StdioScenario extends ScenarioBase {
  transport: "stdio";
  /** File next to index.json with the exact bytes written to stdin. */
  input: string;
  /** Environment on top of the base one; placeholders <url>, <api_key>, <fingerprint>, <fingerprint_colons>. */
  env: Record<string, string>;
  frames: StdioFrame[];
  exit: number;
  stderr_empty: boolean;
  /** Normalized stderr (WORDING). */
  stderr: string;
}

export interface HttpScenario extends ScenarioBase {
  transport: "http";
  frames: HttpFrame[];
}

export type Scenario = StdioScenario | HttpScenario;

export interface FramesGolden {
  format: 1;
  source: string;
  /** File (relative to index.json) whose tools stand for the "<tools/list>" placeholder. */
  tools_list?: string;
  scenarios: Scenario[];
}

export const TOOLS_LIST = "<tools/list>";

export interface LoadedGolden {
  dir: string;
  golden: FramesGolden;
  /** Stdin bytes per stdio scenario id. */
  inputs: Map<string, Uint8Array>;
  /** The expansion of "<tools/list>", when tools_list is set. */
  toolsList?: LValue;
}

/** {tools: [...]} in served order, from a golden/mcp-tools.json document. */
export function toolsListResult(doc: LValue): LValue | undefined {
  if (!isLObject(doc)) return undefined;
  const http = doc.http;
  if (!isLObject(http) || !Array.isArray(http.tools)) return undefined;
  const byName = new Map<string, LValue>();
  for (const t of http.tools) if (isLObject(t) && typeof t.name === "string") byName.set(t.name, t);
  const order = Array.isArray(doc.served_order) ? doc.served_order.filter((n): n is string => typeof n === "string") : [...byName.keys()];
  const tools = order.map((n) => byName.get(n)).filter((t): t is LValue => t !== undefined);
  return { tools };
}

/** One accepted v0.3.0 addition to a recorded tool result (golden/mcp-frames/accepted.json). */
export interface AcceptedAddition {
  scenarios: string[];
  frame: number;
  tool: string;
  /** Items appended, in order, to these arrays of the tool's JSON result. */
  append: Record<string, string[]>;
  reason: string;
  ref: string;
}

function appendTo(result: LObject, key: string, items: string[], where: string): LObject {
  const list = result[key];
  if (!Array.isArray(list)) throw new Error(`${where}: no array ${key} to extend`);
  return { ...result, [key]: [...list, ...items] };
}

/**
 * The golden stays the v0.2.5 record.
 * An accepted addition extends the expected reply of one tools/call frame, in its structured content and its text.
 * A frame that does not call the named tool or lacks the array is a broken entry, so loading fails.
 */
export function applyAccepted(golden: FramesGolden, accepted: AcceptedAddition[]): void {
  for (const a of accepted) {
    for (const id of a.scenarios) {
      const scenario = golden.scenarios.find((s) => s.id === id);
      const frame = scenario?.frames.find((f) => f.n === a.frame);
      const where = `accepted.json ${id} frame ${a.frame}`;
      if (frame === undefined) throw new Error(`${where}: no such frame`);
      if (!sentText(frame).includes(`"name":"${a.tool}"`)) throw new Error(`${where}: does not call ${a.tool}`);
      frame.replies = frame.replies.map((line) => {
        const reply = parseLossless(line);
        if (!isLObject(reply) || !isLObject(reply.result)) throw new Error(`${where}: the reply has no result`);
        let result: LObject = reply.result;
        for (const [key, items] of Object.entries(a.append)) {
          if (isLObject(result.structuredContent)) result = { ...result, structuredContent: appendTo(result.structuredContent, key, items, where) };
          if (Array.isArray(result.content)) {
            result = {
              ...result,
              content: result.content.map((c) => {
                if (!isLObject(c) || typeof c.text !== "string") return c;
                const inner = parseLossless(c.text);
                return isLObject(inner) ? { ...c, text: compact(appendTo(inner, key, items, where)) } : c;
              }),
            };
          }
        }
        return compact({ ...reply, result });
      });
    }
  }
}

export function loadGolden(dir: string): LoadedGolden {
  const index = join(dir, "index.json");
  const golden = JSON.parse(readFileSync(index, "utf8")) as FramesGolden;
  if (golden.format !== 1 || !Array.isArray(golden.scenarios)) throw new Error(`${index}: not a format 1 mcp-frames golden`);
  const inputs = new Map<string, Uint8Array>();
  for (const s of golden.scenarios) {
    if (s.transport === "stdio") inputs.set(s.id, new Uint8Array(readFileSync(join(dir, s.input))));
  }
  let toolsList: LValue | undefined;
  if (golden.tools_list !== undefined) {
    const file = join(dir, golden.tools_list);
    if (!existsSync(file)) throw new Error(`${index}: tools_list ${file} does not exist`);
    toolsList = toolsListResult(parseLossless(readFileSync(file, "utf8")));
    if (toolsList === undefined) throw new Error(`${file}: no http.tools`);
  }
  const acceptedFile = join(dir, "accepted.json");
  if (existsSync(acceptedFile)) {
    const doc = JSON.parse(readFileSync(acceptedFile, "utf8")) as { accepted?: AcceptedAddition[] };
    applyAccepted(golden, doc.accepted ?? []);
  }
  const addedFile = join(dir, "..", ADDED_FILE);
  if (existsSync(addedFile)) applyNamedAdditions(golden, parseLossless(readFileSync(addedFile, "utf8")), toolsList);
  return { dir, golden, inputs, ...(toolsList !== undefined ? { toolsList } : {}) };
}

// Named v0.3.0 additions (golden/added-0.3.0.json, key "mcp_frames"; format in golden/mcp-frames/README.md)

/** The shared file of named additions (lib/added.ts), next to the mcp-frames directory; one top-level key per surface. */
export { ADDED_FILE };
/** This surface's key in ADDED_FILE. */
export const FRAMES_KEY = "mcp_frames";
/** Member of an expected tools/list element that stands for a tool another surface names: compared by name here. */
export const NAMED_TOOL = "<named addition>";
/** Member of an expected v0.2.5 tools/list element that lists the pointers of its named added input properties. */
export const NAMED_PROPERTIES = "<named properties>";

/** A frame the named additions extend: its number, the tool it calls and, for api_request, the path. */
export interface NamedFrame {
  n: number;
  tool: string;
  path?: string;
}

/** Elements v0.3.0 inserts into one array of a tool's JSON result, each right after a given element. */
export interface NamedInsert {
  scenarios: string[];
  frames: NamedFrame[];
  /** The array, a member of the result (in structuredContent and in the JSON of the text content). */
  array: string;
  /** The member that names an object element ("id" for module rows); absent when the array holds strings. */
  key?: string;
  /** In order: the added element and the name of the element the code puts right before it. */
  items: { after: string; value: LValue }[];
  reason: string;
  ref: string;
}

/** The frames whose tools/list answer gains the tools another key of ADDED_FILE names (`from`). */
export interface NamedToolsList {
  from: string;
  scenarios: string[];
  frames: number[];
  reason: string;
  ref: string;
}

/** One tools/list addition as the `from` key lists it: the tool and the tool served right before it (null: first). */
export interface NamedTool {
  name: string;
  after: string | null;
}

function fail(where: string, what: string): never {
  throw new Error(`${ADDED_FILE} ${where}: ${what}`);
}

function stringList(v: LValue | undefined, where: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(where, "expected a list of strings");
  return v as string[];
}

function numberList(v: LValue | undefined, where: string): number[] {
  if (!Array.isArray(v) || v.some((x) => !isLosslessNumber(x) || !Number.isInteger(Number(x.toString())))) fail(where, "expected a list of frame numbers");
  return v.map((x) => Number((x as LosslessNumber).toString()));
}

/** The name of an element: the string itself, or its `key` member. */
function elementName(v: LValue | undefined, key: string | undefined): string | undefined {
  if (key === undefined) return typeof v === "string" ? v : undefined;
  if (!isLObject(v)) return undefined;
  const name = v[key];
  return typeof name === "string" ? name : undefined;
}

/**
 * `list` with each item inserted right after the element named `after`. An item may follow another item, in any
 * order of the list. An `after` that names no element, or an item whose name the list already has, is a broken entry.
 */
export function insertNamed(list: readonly LValue[], items: readonly { after: string | null; value: LValue }[], key: string | undefined, where: string): LValue[] {
  const out = [...list];
  const names = (): (string | undefined)[] => out.map((v) => elementName(v, key));
  for (const item of items) {
    const name = elementName(item.value, key);
    if (name === undefined) fail(where, `an added element without a name: ${compact(item.value)}`);
    if (names().includes(name)) fail(where, `${name} is already in the reply`);
  }
  let pending = [...items];
  while (pending.length > 0) {
    const left = pending.filter((item) => {
      if (item.after === null) {
        out.unshift(item.value);
        return false;
      }
      const pos = names().indexOf(item.after);
      if (pos < 0) return true;
      out.splice(pos + 1, 0, item.value);
      return false;
    });
    if (left.length === pending.length) fail(where, `no element ${(left[0] as { after: string }).after} to put ${elementName(left[0]?.value, key)} after`);
    pending = left;
  }
  return out;
}

/** The frame `n` of a scenario, checked to call `tool` and ask for `path`. */
function namedFrame(golden: FramesGolden, scenario: string, f: NamedFrame, where: string): StdioFrame | HttpFrame {
  const frame = golden.scenarios.find((s) => s.id === scenario)?.frames.find((x) => x.n === f.n);
  if (frame === undefined) fail(where, "no such frame");
  const sent = tryParse(sentText(frame));
  const params = sent.ok && isLObject(sent.value) && isLObject(sent.value.params) ? sent.value.params : undefined;
  if (params?.name !== f.tool) fail(where, `does not call ${f.tool}`);
  if (f.path !== undefined && !(isLObject(params.arguments) && params.arguments.path === f.path)) fail(where, `does not ask for ${f.path}`);
  return frame;
}

/** A tool result with `array` extended in its structured content and in the JSON of its text content. */
function insertIntoResult(result: LObject, insert: NamedInsert, where: string): LObject {
  const extend = (doc: LObject, part: string): LObject => {
    const list = doc[insert.array];
    if (!Array.isArray(list)) fail(where, `no array ${insert.array} in the ${part}`);
    return { ...doc, [insert.array]: insertNamed(list, insert.items, insert.key, where) };
  };
  if (result.isError === true) fail(where, "the golden reply is a tool error");
  if (!isLObject(result.structuredContent) || !Array.isArray(result.content)) fail(where, "the reply has no structured and text content");
  return {
    ...result,
    structuredContent: extend(result.structuredContent, "structured content"),
    content: result.content.map((c) => {
      if (!isLObject(c) || typeof c.text !== "string") return c;
      const inner = parseLossless(c.text);
      if (!isLObject(inner)) fail(where, "the text content is not a JSON object");
      return { ...c, text: compact(extend(inner, "text content")) };
    }),
  };
}

/**
 * A tool result with the named properties in every object `ptr` selects.
 * They go into its structured content and into the JSON of its text content.
 * The text stays compact, with each key at its sorted place.
 */
function propertiesIntoResult(result: LObject, ptr: string, values: LObject, where: string): LObject {
  const put = (doc: LValue, part: string): LValue => {
    try {
      return insertProperties(doc, ptr, values) as LValue;
    } catch (error) {
      return fail(where, `${part}: ${(error as Error).message}`);
    }
  };
  if (result.isError === true) fail(where, "the golden reply is a tool error");
  if (!isLObject(result.structuredContent) || !Array.isArray(result.content)) fail(where, "the reply has no structured and text content");
  return {
    ...result,
    structuredContent: put(result.structuredContent, "structured content"),
    content: result.content.map((c) => {
      if (!isLObject(c) || typeof c.text !== "string") return c;
      return { ...c, text: compact(put(parseLossless(c.text), "text content")) };
    }),
  };
}

/** The entries of `mcp_frames.properties`: named response properties with pinned values, put into tool results. */
function applyNamedProperties(golden: FramesGolden, list: LValue): void {
  if (!Array.isArray(list)) fail(`${FRAMES_KEY}.properties`, "not a list");
  list.forEach((raw, i) => {
    const entry = `${FRAMES_KEY}.properties[${i}]`;
    if (!isLObject(raw) || !Array.isArray(raw.frames) || typeof raw.at !== "string" || !isLObject(raw.values)) fail(entry, "expected scenarios, frames, at and values");
    if (Object.keys(raw.values).length === 0) fail(entry, "values names no property");
    try {
      propertyPointer(raw.at);
    } catch (error) {
      fail(entry, (error as Error).message);
    }
    const { at: ptr, values } = raw;
    const frames = raw.frames.map((f) => {
      if (!isLObject(f) || typeof f.tool !== "string" || !isLosslessNumber(f.n)) fail(entry, "a frame needs n and tool");
      return { n: Number(f.n.toString()), tool: f.tool };
    });
    for (const id of stringList(raw.scenarios, entry)) {
      for (const f of frames) {
        const where = `${entry} ${id} frame ${f.n}`;
        const frame = namedFrame(golden, id, f, where);
        frame.replies = frame.replies.map((line) => {
          const reply = parseLossless(line);
          if (!isLObject(reply) || !isLObject(reply.result)) fail(where, "the reply has no result");
          return compact({ ...reply, result: propertiesIntoResult(reply.result, ptr, values, where) });
        });
      }
    }
  });
}

/** The `{name, after}` tools the key `from` of ADDED_FILE names (its `tools`, or the key itself as a list). */
export function namedTools(doc: LValue, from: string): NamedTool[] | undefined {
  if (!isLObject(doc) || doc[from] === undefined) return undefined;
  const where = `${from}.tools`;
  const section = doc[from];
  const list = Array.isArray(section) ? section : isLObject(section) ? section.tools : undefined;
  if (!Array.isArray(list)) fail(where, "no list of tools");
  return list.map((t, i) => {
    if (!isLObject(t) || typeof t.name !== "string" || !(t.after === null || typeof t.after === "string")) fail(`${where}[${i}]`, 'expected {"name": string, "after": string or null}');
    return { name: t.name, after: t.after };
  });
}

/** The named added input properties of v0.2.5 tools the key `from` names (its `properties`), as --mcp reads them. */
export function namedProperties(doc: LValue, from: string): Record<string, string[]> {
  const section = isLObject(doc) ? doc[from] : undefined;
  if (!isLObject(section) || section.properties === undefined) return {};
  const parsed = ADDED_PROPERTIES.safeParse(section.properties);
  if (!parsed.success) fail(`${from}.properties`, "expected tool name → list of /inputSchema/…/properties/<name> pointers");
  return parsed.data;
}

/**
 * The golden stays the v0.2.5 record. Each named addition is inserted into the expected reply at the place
 * the code puts it. So every v0.2.5 element keeps its index relative to the others and is compared byte for byte.
 * An element nobody named, a named one in another place, or a changed v0.2.5 one is a difference.
 * The tools/list frames gain the tools the key `tools_list.from` names (the --mcp surface, "mcp_tools"),
 * compared by name and position here; --mcp compares their definitions. Without that key they gain nothing.
 */
export function applyNamedAdditions(golden: FramesGolden, doc: LValue, toolsList?: LValue): void {
  if (!isLObject(doc) || doc[FRAMES_KEY] === undefined) return;
  const own = doc[FRAMES_KEY];
  if (!isLObject(own)) fail(FRAMES_KEY, "not an object");
  const inserts = own.insert ?? [];
  if (!Array.isArray(inserts)) fail(`${FRAMES_KEY}.insert`, "not a list");
  inserts.forEach((raw, i) => {
    const entry = `${FRAMES_KEY}.insert[${i}]`;
    if (!isLObject(raw) || typeof raw.array !== "string" || !Array.isArray(raw.frames) || !Array.isArray(raw.items)) fail(entry, "expected scenarios, frames, array and items");
    const insert: NamedInsert = {
      scenarios: stringList(raw.scenarios, entry),
      frames: raw.frames.map((f) => {
        if (!isLObject(f) || typeof f.tool !== "string" || !isLosslessNumber(f.n)) fail(entry, "a frame needs n and tool");
        return { n: Number(f.n.toString()), tool: f.tool, ...(typeof f.path === "string" ? { path: f.path } : {}) };
      }),
      array: raw.array,
      ...(typeof raw.key === "string" ? { key: raw.key } : {}),
      items: raw.items.map((item) => {
        if (!isLObject(item) || typeof item.after !== "string" || item.value === undefined) fail(entry, "an item needs after and value");
        return { after: item.after, value: item.value };
      }),
      reason: typeof raw.reason === "string" ? raw.reason : "",
      ref: typeof raw.ref === "string" ? raw.ref : "",
    };
    for (const id of insert.scenarios) {
      for (const f of insert.frames) {
        const where = `${entry} ${id} frame ${f.n}`;
        const frame = namedFrame(golden, id, f, where);
        frame.replies = frame.replies.map((line) => {
          const reply = parseLossless(line);
          if (!isLObject(reply) || !isLObject(reply.result)) fail(where, "the reply has no result");
          return compact({ ...reply, result: insertIntoResult(reply.result, insert, where) });
        });
      }
    }
  });
  if (own.properties !== undefined) applyNamedProperties(golden, own.properties);
  if (own.tools_list === undefined) return;
  const tl = own.tools_list;
  if (!isLObject(tl) || typeof tl.from !== "string") fail(`${FRAMES_KEY}.tools_list`, "expected from, scenarios and frames");
  const tools = namedTools(doc, tl.from);
  if (tools === undefined) return;
  const base = isLObject(toolsList) && Array.isArray(toolsList.tools) ? toolsList.tools : fail(`${FRAMES_KEY}.tools_list`, "index.json has no tools_list to extend");
  const items = tools.map((t) => ({ after: t.after, value: { name: t.name, [NAMED_TOOL]: tl.from } as LValue }));
  // Named input properties of v0.2.5 tools: the tool's element carries their pointers, resolved per answer.
  const props = namedProperties(doc, tl.from);
  const baseNames = base.map((t) => (isLObject(t) && typeof t.name === "string" ? t.name : ""));
  const problems = withAdditions(baseNames, { tools: [], properties: props }).problems;
  if (problems.length > 0) fail(`${tl.from}.properties`, problems.join("; "));
  const marked = base.map((t) => (isLObject(t) && typeof t.name === "string" && props[t.name] !== undefined ? { ...t, [NAMED_PROPERTIES]: props[t.name] as string[] } : t));
  const extended = insertNamed(marked, items, "name", `${tl.from}.tools`);
  for (const id of stringList(tl.scenarios, `${FRAMES_KEY}.tools_list`)) {
    for (const n of numberList(tl.frames, `${FRAMES_KEY}.tools_list`)) {
      const where = `${FRAMES_KEY}.tools_list ${id} frame ${n}`;
      const frame = golden.scenarios.find((s) => s.id === id)?.frames.find((x) => x.n === n);
      if (frame === undefined) fail(where, "no such frame");
      frame.replies = frame.replies.map((line) => {
        const reply = parseLossless(line);
        if (!isLObject(reply) || reply.result !== TOOLS_LIST) fail(where, "the reply is not the v0.2.5 tools/list");
        return compact({ ...reply, result: { tools: extended } });
      });
    }
  }
}

/**
 * An expected tools/list element that stands for a named tool takes the actual element at its index
 * when the names agree. So the named tool is compared by name and position; every other element compares in full.
 */
export function resolveNamedTools(golden: LValue, actual: LValue): LValue {
  if (!isLObject(golden) || !isLObject(golden.result) || !Array.isArray(golden.result.tools)) return golden;
  const theirs = isLObject(actual) && isLObject(actual.result) && Array.isArray(actual.result.tools) ? actual.result.tools : [];
  const tools = golden.result.tools.map((t, i) => {
    if (!isLObject(t) || t[NAMED_TOOL] === undefined) return t;
    const a = theirs[i];
    return isLObject(a) && a.name === t.name ? a : t;
  });
  return { ...golden, result: { ...golden.result, tools } };
}

/** `v` as plain JSON (lossless numbers become numbers), for the schema comparison. */
function plainJson(v: LValue | undefined): Json | undefined {
  return v === undefined ? undefined : (JSON.parse(compact(v)) as Json);
}

/** `v` with `value` put at the JSON pointer `ptr` (its parent must exist), copied along the path. */
function putAt(v: LValue | undefined, tokens: string[], value: LValue): LValue {
  const [head, ...rest] = tokens;
  if (head === undefined) return value;
  if (Array.isArray(v)) return v.map((x, i) => (String(i) === head ? putAt(x, rest, value) : x));
  if (isLObject(v)) return { ...v, [head]: putAt(v[head], rest, value) };
  return v ?? null;
}

/**
 * An expected v0.2.5 tools/list element with named added input properties gains each property --mcp accepts, taken
 * from the actual element at its index (same name). Those properties are absent from v0.2.5, at exactly the named
 * place (lib/mcp.ts namedSchemaDiffs). So the rest of the tool still compares in full. A named property the answer
 * lacks is a difference.
 */
export function resolveNamedProperties(golden: LValue, actual: LValue): { golden: LValue; diffs: Diff[] } {
  if (!isLObject(golden) || !isLObject(golden.result) || !Array.isArray(golden.result.tools)) return { golden, diffs: [] };
  const theirs = isLObject(actual) && isLObject(actual.result) && Array.isArray(actual.result.tools) ? actual.result.tools : [];
  const diffs: Diff[] = [];
  const tools = golden.result.tools.map((t, i) => {
    if (!isLObject(t) || !Array.isArray(t[NAMED_PROPERTIES])) return t;
    const { [NAMED_PROPERTIES]: list, ...tool } = t;
    const named = (list as LValue[]).filter((p): p is string => typeof p === "string");
    const a = theirs[i];
    // Another tool at this index: the name difference reports it.
    if (!isLObject(a) || a.name !== tool.name) return tool;
    let out: LObject = tool;
    const seen = new Set<string>();
    for (const key of ["inputSchema", "outputSchema"]) {
      for (const d of namedSchemaDiffs(key, plainJson(tool[key]), plainJson(a[key]), named).accepted) {
        const value = at(a[key] as Json, d.actualAt) as LValue | undefined;
        if (value === undefined) continue;
        seen.add(d.named);
        out = { ...out, [key]: putAt(out[key], d.goldenAt.split("/").slice(1).map(unescapeToken), value) };
      }
    }
    for (const p of named.filter((x) => !seen.has(x))) diffs.push({ path: `/result/tools/${i}${p}`, cls: "behaviour", severity: "error", message: "named added property not served" });
    return out;
  });
  return { golden: { ...golden, result: { ...golden.result, tools } }, diffs };
}

/**
 * The frames of a stdin byte stream: one per line, split on LF, as `omzero mcp` reads them. On bytes, not
 * text: a CR stays in the frame, invalid UTF-8 stays as sent, and a last line without LF is kept and marked.
 */
export function splitInput(input: Uint8Array): { bytes: Uint8Array; eol: boolean }[] {
  const out: { bytes: Uint8Array; eol: boolean }[] = [];
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0x0a) {
      out.push({ bytes: input.subarray(start, i), eol: true });
      start = i + 1;
    }
  }
  if (start < input.length) out.push({ bytes: input.subarray(start), eol: false });
  return out;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });
const LOOSE_UTF8 = new TextDecoder("utf-8");

/** `sent` for UTF-8 bytes, else `sent_base64`. */
export function sentField(bytes: Uint8Array): { sent: string } | { sent_base64: string } {
  try {
    return { sent: STRICT_UTF8.decode(bytes) };
  } catch {
    return { sent_base64: Buffer.from(bytes).toString("base64") };
  }
}

export function sentBytes(frame: { sent?: string; sent_base64?: string }): Uint8Array {
  if (frame.sent_base64 !== undefined) return new Uint8Array(Buffer.from(frame.sent_base64, "base64"));
  return new TextEncoder().encode(frame.sent ?? "");
}

export function sentText(frame: { sent?: string; sent_base64?: string }): string {
  return frame.sent ?? LOOSE_UTF8.decode(sentBytes(frame));
}

// Normalization (golden/mcp-frames/README.md, "Normalization"), applied to golden and actual alike

export interface FrameNormalize {
  /** Base URLs → <url> (the server's, without a trailing slash). */
  urls: string[];
  apiKey?: string;
  fingerprint?: string;
  /** Scenarios that use fixtures: each captured value and its `<fixture:NAME>`, the longest first (lib/fixtures.ts). */
  fixtures?: [string, string][];
  /** Whole strings equal to one of these become <version>. */
  versions: string[];
}

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;

export function normalizeString(text: string, n: FrameNormalize): string {
  let out = text;
  if (n.apiKey !== undefined && n.apiKey !== "") out = out.replaceAll(n.apiKey, "<api_key>");
  for (const url of n.urls.filter((u) => u !== "").toSorted((a, b) => b.length - a.length)) out = out.replaceAll(url, "<url>");
  if (n.fingerprint !== undefined && n.fingerprint !== "") {
    for (const form of fingerprintForms(n.fingerprint)) if (form !== "") out = out.replaceAll(form, "<fingerprint>");
  }
  for (const [value, placeholder] of n.fixtures ?? []) if (value !== "") out = out.replaceAll(value, placeholder);
  out = out.replace(UUID, "<uuid>").replace(TIMESTAMP, "<timestamp>");
  return n.versions.includes(out) ? "<version>" : out;
}

export function normalizeValue(v: LValue, n: FrameNormalize): LValue {
  if (typeof v === "string") return normalizeString(v, n);
  if (Array.isArray(v)) return v.map((x) => normalizeValue(x, n));
  if (isLObject(v)) {
    const out: LObject = {};
    for (const [k, x] of Object.entries(v)) out[k] = normalizeValue(x, n);
    return out;
  }
  return v;
}

/** A reply line normalized; with `toolsList`, a tools/list result equal to it becomes "<tools/list>". */
export function normalizeLine(line: string, n: FrameNormalize, toolsList?: LValue): string {
  const parsed = tryParse(line);
  if (!parsed.ok) return normalizeString(line, n);
  const value = normalizeValue(parsed.value, n);
  const swap = (m: LValue): LValue => {
    if (toolsList !== undefined && isLObject(m) && m.result !== undefined && canonical(m.result) === canonical(toolsList)) return { ...m, result: TOOLS_LIST };
    return m;
  };
  return compact(Array.isArray(value) ? value.map(swap) : swap(value));
}

/** The versions an answer reports in serverInfo.version (initialize), when they look like a release. */
export function serverVersions(messages: LValue[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (!isLObject(m) || !isLObject(m.result) || !isLObject(m.result.serverInfo)) continue;
    const v = m.result.serverInfo.version;
    if (typeof v === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v)) out.push(v);
  }
  return out;
}

// Running a stdio scenario

export interface StdioRun {
  stdout: string;
  /** stdout split into lines (a last line without newline included). */
  lines: string[];
  /** Whether stdout ended in the middle of a line. */
  partialLastLine: boolean;
  /** Lines read after each written chunk (paced runs only). */
  perChunk?: string[][];
  exit: number | null;
  signal: string | null;
  stderr: string;
  timedOut: boolean;
  /** Set when the command could not be started. */
  spawnError?: string;
}

export interface StdioOptions {
  timeoutSeconds: number;
  /** Write one chunk at a time and wait until stdout has been quiet for quietMs (recording). */
  paced?: { chunks: Uint8Array[]; quietMs: number };
}

/** The command's argv with its program resolved like a shell would, plus its leading NAME=value words. */
export function resolveCommand(line: string): { argv: string[]; env: Record<string, string> } {
  const { argv, env } = commandAndEnv(line);
  const [cmd, ...rest] = argv as [string, ...string[]];
  const program = cmd.includes("/") ? (isAbsolute(cmd) ? cmd : resolve(cmd)) : (Bun.which(cmd) ?? cmd);
  return { argv: [program, ...rest], env };
}

/** Runs the command with exactly `env`, writes `input` (or the paced chunks) to stdin, then closes it. */
export async function runStdio(argv: string[], env: Record<string, string>, input: Uint8Array, options: StdioOptions): Promise<StdioRun> {
  const [cmd, ...args] = argv as [string, ...string[]];
  const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let errBytes = 0;
  let lastData = Date.now();
  let timedOut = false;
  let spawnError: string | undefined;
  let exited = false;
  child.stdout.on("data", (b: Buffer) => {
    out.push(b);
    lastData = Date.now();
  });
  child.stderr.on("data", (b: Buffer) => {
    if (errBytes < 65536) err.push(b);
    errBytes += b.length;
  });
  child.stdin.on("error", () => {
    // EPIPE when the program exits before reading everything
  });
  const closed = new Promise<{ code: number | null; signal: string | null }>((done) => {
    child.on("error", (e) => {
      spawnError = e.message;
      exited = true;
      done({ code: null, signal: null });
    });
    child.on("close", (code, signal) => {
      exited = true;
      done({ code, signal });
    });
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, options.timeoutSeconds * 1000);
  const completeLines = (): string[] => {
    const lines = Buffer.concat(out).toString("utf8").split("\n");
    lines.pop();
    return lines;
  };
  const perChunk: string[][] = [];
  let seen = 0;
  if (options.paced) {
    for (const chunk of options.paced.chunks) {
      if (exited) break;
      child.stdin.write(Buffer.from(chunk));
      lastData = Date.now();
      while (Date.now() - lastData < options.paced.quietMs) {
        await Promise.race([closed, Bun.sleep(25)]);
        if (exited) break;
      }
      const lines = completeLines();
      perChunk.push(lines.slice(seen));
      seen = lines.length;
    }
    child.stdin.end();
  } else {
    child.stdin.end(Buffer.from(input));
  }
  const { code, signal } = await closed;
  clearTimeout(timer);
  const stdout = Buffer.concat(out).toString("utf8");
  const lines = stdout.split("\n");
  const partialLastLine = lines[lines.length - 1] !== "";
  if (!partialLastLine) lines.pop();
  if (options.paced) {
    // Output after the last chunk (or after the program stopped reading) belongs to the last chunk written.
    if (perChunk.length === 0) perChunk.push([]);
    perChunk[perChunk.length - 1]?.push(...lines.slice(seen));
  }
  return {
    stdout,
    lines,
    partialLastLine,
    ...(options.paced ? { perChunk } : {}),
    exit: code,
    signal,
    stderr: Buffer.concat(err).toString("utf8"),
    timedOut,
    ...(spawnError !== undefined ? { spawnError } : {}),
  };
}

// Running an HTTP frame

export interface HttpRun {
  status: number;
  contentType: string | null;
  contentTypeRaw: string | null;
  body: Uint8Array;
  sessionId: boolean;
}

export function mediaType(header: string | null): string | null {
  if (header === null) return null;
  return header.split(";")[0]?.trim().toLowerCase() ?? null;
}

/** Fills <api_key>, <fingerprint> … in a header or env value; undefined when a placeholder has no value. */
export function fillPlaceholders(text: string, values: Record<string, string | undefined>): string | undefined {
  let missing = false;
  const out = text.replace(/<(url|api_key|fingerprint|fingerprint_colons)>/g, (all, name: string) => {
    const v = values[name];
    if (v === undefined) {
      missing = true;
      return all;
    }
    return v;
  });
  return missing ? undefined : out;
}

/** The frame's method and body with the fixtures filled in (a body that is not UTF-8 keeps its other bytes). */
function withFixtures(frame: HttpFrame, fixtures: FixtureResult): Pick<HttpFrame, "method" | "sent" | "sent_base64"> {
  if (frame.sent !== undefined) return { method: frame.method, sent: fillFixtures(frame.sent, fixtures.values) };
  if (frame.sent_base64 !== undefined) return { method: frame.method, sent_base64: Buffer.from(fillFixtureBytes(sentBytes(frame), fixtures.values)).toString("base64") };
  return { method: frame.method };
}

/** Sends one frame with exactly `headers` (no Authorization unless they hold one). */
export async function runHttpFrame(endpoint: string, frame: Pick<HttpFrame, "method" | "sent" | "sent_base64">, headers: Record<string, string>, http: Omit<HttpOptions, "token">): Promise<HttpRun> {
  const hasBody = frame.sent !== undefined || frame.sent_base64 !== undefined;
  const response = await request(
    endpoint,
    {
      method: frame.method,
      headers,
      // Bytes, so fetch adds no Content-Type of its own.
      ...(hasBody ? { body: sentBytes(frame) } : {}),
    },
    { insecure: http.insecure, timeoutSeconds: http.timeoutSeconds, ...(http.fingerprint !== undefined ? { fingerprint: http.fingerprint } : {}) },
  );
  const body = new Uint8Array(await response.arrayBuffer());
  const raw = response.headers.get("content-type");
  return { status: response.status, contentType: mediaType(raw), contentTypeRaw: raw, body, sessionId: response.headers.has("mcp-session-id") };
}

function isRpc(v: LValue): boolean {
  return isLObject(v) && ("jsonrpc" in v || ("id" in v && ("result" in v || "error" in v)));
}

/** The kind of an answer's body and the JSON-RPC messages in it. */
export function readBody(contentType: string | null, body: Uint8Array): { kind: BodyKind; messages: string[]; text: string } {
  const text = LOOSE_UTF8.decode(body);
  if (body.length === 0) return { kind: "empty", messages: [], text };
  if (contentType === "text/event-stream") {
    // The data of each complete event, as an EventSource client reads it (empty priming events skipped).
    const messages: string[] = [];
    createParser({
      onEvent: (event) => {
        if (event.data !== "") messages.push(event.data);
      },
    }).feed(text);
    return { kind: "sse", messages, text };
  }
  const parsed = tryParse(text);
  if (!parsed.ok) return { kind: "text", messages: [], text };
  const v = parsed.value;
  if (Array.isArray(v) && v.length > 0 && v.every(isRpc)) return { kind: "json-rpc-batch", messages: v.map(compact), text };
  if (isRpc(v)) return { kind: "json-rpc", messages: [text.trim()], text };
  return { kind: "json", messages: [], text };
}

// Comparison

interface Diff {
  path: string;
  cls: "behaviour" | "wording";
  severity: "error" | "warning";
  message: string;
}

/** Differences shown per reply; more become one "… more" finding. */
const MAX_DIFFS = 12;

function excerpt(text: string, max = 120): string {
  const one = text.replace(/\s+/g, " ");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function display(v: LValue | undefined): string {
  return v === undefined ? "(absent)" : excerpt(canonical(v));
}

type ProseRule = (path: string[]) => boolean;

/** A string that holds JSON (an object or an array), parsed. */
function embedded(text: string): LValue | undefined {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return undefined;
  const parsed = tryParse(t);
  return parsed.ok ? parsed.value : undefined;
}

function diffValues(g: LValue | undefined, a: LValue | undefined, path: string[], prose: ProseRule, out: Diff[]): void {
  if (out.length > MAX_DIFFS) return;
  const where = path.length === 0 ? "/" : `/${path.join("/")}`;
  const gk = kindOf(g);
  const ak = kindOf(a);
  if (gk !== ak) {
    // A prose string present on one side only is still WORDING.
    const wording = prose(path) && ((gk === "string" && ak === "absent") || (gk === "absent" && ak === "string"));
    out.push({ path: where, cls: wording ? "wording" : "behaviour", severity: wording ? "warning" : "error", message: `golden ${display(g)}, actual ${display(a)}` });
    return;
  }
  if (g === undefined || a === undefined || g === null || a === null) return;
  if (typeof g === "boolean" || isLosslessNumber(g)) {
    if (compact(g) !== compact(a)) out.push({ path: where, cls: "behaviour", severity: "error", message: `golden ${compact(g)}, actual ${compact(a as LValue)}` });
    return;
  }
  if (typeof g === "string" && typeof a === "string") {
    if (g === a) return;
    if (prose(path)) {
      out.push({ path: where, cls: "wording", severity: "warning", message: `golden ${JSON.stringify(excerpt(g, 200))}, actual ${JSON.stringify(excerpt(a, 200))}` });
      return;
    }
    const ge = embedded(g);
    const ae = embedded(a);
    if (ge !== undefined && ae !== undefined) {
      const before = out.length;
      diffValues(ge, ae, [...path, "(json)"], prose, out);
      if (out.length === before) out.push({ path: where, cls: "behaviour", severity: "warning", message: "the same JSON value, serialized differently (key order or spacing)" });
      return;
    }
    out.push({ path: where, cls: "behaviour", severity: "error", message: `golden ${JSON.stringify(excerpt(g, 200))}, actual ${JSON.stringify(excerpt(a, 200))}` });
    return;
  }
  if (Array.isArray(g) && Array.isArray(a)) {
    if (g.length !== a.length) {
      out.push({ path: where, cls: "behaviour", severity: "error", message: `array of ${g.length} in golden, ${a.length} in actual` });
    }
    for (let i = 0; i < Math.min(g.length, a.length); i++) diffValues(g[i], a[i], [...path, String(i)], prose, out);
    return;
  }
  if (isLObject(g) && isLObject(a)) {
    for (const k of [...new Set([...Object.keys(g), ...Object.keys(a)])].toSorted()) diffValues(g[k], a[k], [...path, k], prose, out);
  }
}

/** A string, or an object or array whose leaves are all strings. */
function isProse(v: LValue | undefined): boolean {
  if (typeof v === "string") return true;
  if (Array.isArray(v)) return v.every(isProse);
  if (isLObject(v)) return Object.values(v).every(isProse);
  return false;
}

/** Prose in a JSON-RPC message: error.message, string leaves of error.data, and the texts of a tool error result. */
function rpcProse(golden: LValue): ProseRule {
  const toolError = isLObject(golden) && isLObject(golden.result) && golden.result.isError === true;
  return (p) => {
    if (p[0] === "error") return p[1] === "message" || p[1] === "data";
    if (p[0] === "result" && toolError) {
      if (p[1] === "content") return p[3] === "text";
      if (p[1] === "structuredContent" && p[2] === "error") return p.includes("message") || p.includes("hint");
    }
    return false;
  };
}

/** Prose in a JSON error body that is not JSON-RPC ({"error": {"code", "message", "hint", "fields"}}). */
const bodyProse: ProseRule = (p) => p.includes("message") || p.includes("hint") || p.includes("detail");

/** "404 not_found: …" → "404 not_found"; the status and code of a tool error text are BEHAVIOUR. */
function statusCode(text: string): string | undefined {
  return /^(\d{3} [A-Za-z0-9_.-]+):/.exec(text)?.[1];
}

function answerKind(m: LObject): string {
  if ("error" in m) return `an error ${display(m.error)}`;
  if ("result" in m) return `a result ${display(m.result)}`;
  return "neither a result nor an error";
}

/** At most MAX_DIFFS differences, then one that counts the rest. */
function capped(out: Diff[]): Diff[] {
  if (out.length <= MAX_DIFFS) return out;
  return [...out.slice(0, MAX_DIFFS), { path: "…", cls: "behaviour", severity: "error", message: "more differences, not shown" }];
}

/** Compares one JSON-RPC message (already normalized) with its golden. */
export function diffMessage(golden: LValue, actual: LValue, toolsList?: LValue): Diff[] {
  const out: Diff[] = [];
  let g = golden;
  if (toolsList !== undefined && isLObject(g) && g.result === TOOLS_LIST) g = { ...g, result: toolsList };
  g = resolveNamedTools(g, actual);
  const props = resolveNamedProperties(g, actual);
  g = props.golden;
  out.push(...props.diffs);
  if (isLObject(g) && isLObject(actual)) {
    const gi = idText(g);
    const ai = idText(actual);
    if (gi !== ai) out.push({ path: "/id", cls: "behaviour", severity: "error", message: `id echoed as ${ai}, golden ${gi}` });
    if ("error" in g !== "error" in actual || "result" in g !== "result" in actual) {
      out.push({ path: "/", cls: "behaviour", severity: "error", message: `golden answered with ${answerKind(g)}, actual with ${answerKind(actual)}` });
      return out;
    }
    const rest = (o: LObject): LObject => Object.fromEntries(Object.entries(o).filter(([k]) => k !== "id"));
    const gr = rest(g);
    const ar = rest(actual);
    // error.data that is only prose (on the golden side, or on the actual side when the golden has none) is WORDING as a whole.
    const ge = isLObject(gr.error) ? gr.error : undefined;
    const ae = isLObject(ar.error) ? ar.error : undefined;
    if (ge !== undefined && ae !== undefined && (ge.data !== undefined ? isProse(ge.data) : isProse(ae.data))) {
      if (ae.data === undefined ? ge.data !== undefined : ge.data === undefined || canonical(ge.data) !== canonical(ae.data)) {
        out.push({ path: "/error/data", cls: "wording", severity: "warning", message: `golden ${display(ge.data)}, actual ${display(ae.data)}` });
      }
      gr.error = Object.fromEntries(Object.entries(ge).filter(([k]) => k !== "data"));
      ar.error = Object.fromEntries(Object.entries(ae).filter(([k]) => k !== "data"));
    }
    diffValues(gr, ar, [], rpcProse(g), out);
    // A tool error's text: its "NNN code:" prefix is BEHAVIOUR.
    if (isLObject(g.result) && g.result.isError === true && isLObject(actual.result)) {
      const texts = (r: LObject) => (Array.isArray(r.content) ? r.content.map((c) => (isLObject(c) && typeof c.text === "string" ? c.text : "")) : []);
      const gt = texts(g.result);
      const actualTexts = texts(actual.result);
      gt.forEach((t, i) => {
        const gs = statusCode(t);
        const as = statusCode(actualTexts[i] ?? "");
        if (gs !== as) out.push({ path: `/result/content/${i}/text`, cls: "behaviour", severity: "error", message: `status and code ${gs ?? "(none)"} in golden, ${as ?? "(none)"} in actual` });
      });
    }
    return capped(out);
  }
  diffValues(g, actual, [], () => false, out);
  return capped(out);
}

function parseOrText(line: string): LValue {
  const parsed = tryParse(line);
  return parsed.ok ? parsed.value : line;
}

export interface Pair {
  g?: number;
  a?: number;
  /** Paired by id across positions: the order differs. */
  moved?: boolean;
}

/**
 * First pair golden and actual replies by the longest common subsequence of their ids.
 * Next pair replies with the same id even when their positions differ.
 * Pair remaining replies within each gap by position when their ids name no request.
 */
export function alignReplies(golden: string[], actual: string[], requestIdSet: Set<string>): Pair[] {
  const gk = golden.map((l) => idText(parseOrText(l)));
  const ak = actual.map((l) => idText(parseOrText(l)));
  const n = gk.length;
  const m = ak.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = gk[i] === ak[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: Pair[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (gk[i] === ak[j]) pairs.push({ g: i++, a: j++ });
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) pairs.push({ g: i++ });
    else pairs.push({ a: j++ });
  }
  while (i < n) pairs.push({ g: i++ });
  while (j < m) pairs.push({ a: j++ });
  // Same id, other position.
  for (const p of pairs) {
    if (p.a === undefined || p.g !== undefined) continue;
    const key = ak[p.a];
    if (key === "null" || key === "(none)") continue;
    const q = pairs.find((x) => x.a === undefined && x.g !== undefined && gk[x.g] === key);
    if (q) {
      q.a = p.a;
      q.moved = true;
      p.a = -1;
    }
  }
  const merged = pairs.filter((p) => p.a !== -1);
  // In each run of unpaired entries, pair replies by position if the actual id is not a request id.
  // This covers wrongly echoed ids and null ids.
  const result: Pair[] = [];
  let k = 0;
  while (k < merged.length) {
    const p = merged[k] as Pair;
    if (p.g !== undefined && p.a !== undefined) {
      result.push(p);
      k++;
      continue;
    }
    const run: Pair[] = [];
    while (k < merged.length && !((merged[k] as Pair).g !== undefined && (merged[k] as Pair).a !== undefined)) run.push(merged[k++] as Pair);
    const gs = run.filter((x) => x.g !== undefined).map((x) => x.g as number);
    const as = run.filter((x) => x.a !== undefined).map((x) => x.a as number);
    const free = as.filter((a) => !requestIdSet.has(ak[a] as string) || ak[a] === "null");
    const taken = new Set<number>();
    const out: Pair[] = [];
    for (const g of gs) {
      const a = free.find((x) => !taken.has(x));
      if (a !== undefined) {
        taken.add(a);
        out.push({ g, a });
      } else out.push({ g });
    }
    for (const a of as) if (!taken.has(a)) out.push({ a });
    result.push(...out);
  }
  return result;
}

export interface CompareContext {
  scenario: string;
  /** WORDING differences are errors (--strict-wording). */
  strictWording?: boolean;
  normalize: FrameNormalize;
  toolsList?: LValue;
  push(f: Finding): void;
}

function frameLabel(n: number, sent: string): string {
  return `frame ${n}: ${excerpt(sent, 90)}`;
}

function pushDiffs(ctx: CompareContext, group: string[], prefix: string, diffs: Diff[]): void {
  for (const d of diffs) {
    ctx.push({
      severity: d.cls === "wording" && ctx.strictWording === true ? "error" : d.severity,
      class: d.cls,
      group,
      field: `${prefix}${d.path === "/" ? "" : d.path}${d.cls === "wording" ? " (wording)" : ""}`,
      message: d.message,
    });
  }
}

/** Pairs the actual reply lines with the frames' golden replies and reports every difference by frame. */
function compareReplies(
  ctx: CompareContext,
  frames: { n: number; sent: string; replies: string[] }[],
  actualLines: string[],
): { matched: number } {
  const flat: { frame: number; line: string }[] = [];
  frames.forEach((f, fi) => f.replies.forEach((line) => flat.push({ frame: fi, line })));
  const actual = actualLines.map((l) => normalizeLine(l, ctx.normalize));
  const ids = new Set(frames.flatMap((f) => requestIds(f.sent)));
  const pairs = alignReplies(
    flat.map((x) => x.line),
    actual,
    ids,
  );
  // Each pair's neighbours: the frames of the closest paired golden replies before and after it.
  const frameAt = (p: Pair) => (p.g !== undefined ? (flat[p.g] as { frame: number }).frame : undefined);
  const next: number[] = Array.from({ length: pairs.length }, () => frames.length - 1);
  for (let k = pairs.length - 2; k >= 0; k--) next[k] = frameAt(pairs[k + 1] as Pair) ?? (next[k + 1] as number);
  let matched = 0;
  let lastFrame = 0;
  pairs.forEach((p, k) => {
    let fi = frameAt(p);
    if (fi !== undefined) lastFrame = fi;
    else {
      // An unexpected reply: the frame between its neighbours whose request has its id, else the first
      // one there that the golden answers with nothing, else the frame before it.
      const id = idText(parseOrText(actual[p.a as number] as string));
      const hi = next[k] as number;
      let byId: number | undefined;
      let silent: number | undefined;
      for (let i = lastFrame; i <= hi; i++) {
        const f = frames[i] as { sent: string; replies: string[] };
        if (byId === undefined && id !== "null" && requestIds(f.sent).includes(id)) byId = i;
        if (silent === undefined && i > lastFrame && f.replies.length === 0) silent = i;
      }
      fi = byId ?? silent ?? lastFrame;
    }
    const frame = frames[fi] as { n: number; sent: string; replies: string[] };
    const group = [ctx.scenario, frameLabel(frame.n, frame.sent)];
    if (p.g !== undefined && p.a !== undefined) {
      const g = parseOrText((flat[p.g] as { line: string }).line);
      const a = parseOrText(actual[p.a] as string);
      const diffs = diffMessage(g, a, ctx.toolsList);
      if (p.moved) ctx.push({ severity: "warning", group, field: "reply order", message: `reply ${idText(a)} came at another position than in the golden` });
      if (diffs.every((d) => d.severity === "warning")) matched++;
      pushDiffs(ctx, group, "reply", diffs);
    } else if (p.g !== undefined) {
      ctx.push({ severity: "error", group, field: "reply", message: `missing: golden answered ${excerpt((flat[p.g] as { line: string }).line)}, actual sent no such reply` });
    } else if (p.a !== undefined) {
      ctx.push({ severity: "error", group, field: "reply", message: `unexpected reply ${excerpt(actual[p.a] as string)}${frame.replies.length === 0 ? " (golden: no reply)" : ""}` });
    }
  });
  return { matched };
}

// Checking

export interface Server {
  /** Base URL, no trailing slash. */
  url?: string;
  apiKey?: string;
  fingerprint?: string;
}

export interface FramesOptions {
  timeoutSeconds: number;
  /** Versions normalized to <version> besides the server's own: 0.2.5 and --actual-version. */
  versions: string[];
  filter?: RegExp;
  /** WORDING differences are errors. */
  strictWording?: boolean;
  /** TLS for HTTP targets (the token is taken from the frames' headers). */
  http: Omit<HttpOptions, "token">;
  /** What golden/cli/fixtures.json made on the server, for scenarios that name a fixture; without it they are skipped. */
  fixtures?: FixtureResult;
}

/** The fixtures a scenario uses: each `<fixture:NAME>` in it (sent bodies, replies, env, headers) or in its stdin. */
export function scenarioFixtures(s: Scenario, input?: Uint8Array): Set<string> {
  return fixtureNames(JSON.stringify(s) + (input === undefined ? "" : Buffer.from(input).toString("latin1")));
}

/**
 * Whether a scenario can run with the fixtures.
 * Without them it is a skip, and a fixture it needs that failed is a problem.
 * Otherwise the answer holds the fixtures to fill in and normalize back.
 * A scenario that uses none gets no fixtures and runs as before.
 */
function scenarioUse(s: Scenario, input: Uint8Array | undefined, fixtures: FixtureResult | undefined): { skip: string } | { problem: string } | { fixtures?: FixtureResult } {
  const names = scenarioFixtures(s, input);
  if (names.size === 0) return {};
  if (fixtures === undefined) return { skip: `needs the fixtures of golden/cli/${FIXTURES_FILE}, made on a live server (--live or --server-profile)` };
  const problem = fixtureProblem(names, fixtures);
  return problem !== undefined ? { problem } : { fixtures };
}

function placeholders(server: Server): Record<string, string | undefined> {
  const fp = server.fingerprint;
  const colons = fp !== undefined ? fingerprintForms(fp)[1] : undefined;
  return { url: server.url, api_key: server.apiKey, fingerprint: fp?.replaceAll(":", "").toLowerCase(), fingerprint_colons: colons };
}

/** Replays the stdio scenarios against a command line ("omzero mcp", "bun main.ts mcp"). */
export async function checkStdio(loaded: LoadedGolden, command: string, server: Server, options: FramesOptions): Promise<Section> {
  const section = newSection("mcp", `frames over stdio: ${command} vs golden/mcp-frames`);
  const wordingSeverity = options.strictWording === true ? "error" : "warning";
  let resolved: { argv: string[]; env: Record<string, string> };
  try {
    resolved = resolveCommand(command);
  } catch (error) {
    section.failure = (error as Error).message;
    return section;
  }
  const values = placeholders(server);
  // Scenario variables provide server details and credentials.
  // Exclude caller-supplied OMZ_* values so each scenario controls its own values.
  const SERVER_ENV = /^OMZ_(URL|API_KEY|FINGERPRINT|PROFILE)$/;
  const commandEnv = Object.fromEntries(Object.entries(resolved.env).filter(([k]) => !SERVER_ENV.test(k)));
  const ignored = Object.keys(resolved.env).filter((k) => SERVER_ENV.test(k));
  if (ignored.length > 0) section.notes.push(`${ignored.join(", ")} of the command ignored: the scenarios set the server from --live, --token and --fingerprint`);
  let scenarios = 0;
  let frames = 0;
  let replies = 0;
  let matched = 0;
  for (const s of loaded.golden.scenarios) {
    if (s.transport !== "stdio") continue;
    if (options.filter && !options.filter.test(s.id)) continue;
    const env: Record<string, string> = {};
    const missing = new Set<string>();
    if (s.needs === "server" && server.url === undefined) missing.add("<url>");
    for (const [k, v] of Object.entries(s.env)) {
      const filled = fillPlaceholders(v, values);
      if (filled === undefined) for (const m of v.match(/<[a-z_]+>/g) ?? []) if (values[m.slice(1, -1)] === undefined) missing.add(m);
      if (filled !== undefined) env[k] = filled;
    }
    if (missing.size > 0) {
      section.skipped.push({ id: s.id, reason: `needs a live server (${[...missing].join(", ")}): --live or --server-profile, --token, --fingerprint` });
      continue;
    }
    const golden = loaded.inputs.get(s.id) ?? new Uint8Array();
    const use = scenarioUse(s, golden, options.fixtures);
    if ("skip" in use) {
      section.skipped.push({ id: s.id, reason: use.skip });
      continue;
    }
    if ("problem" in use) {
      section.findings.push({ severity: "error", group: [s.id], field: "fixtures", message: `could not run: ${use.problem}` });
      continue;
    }
    const fixtures = use.fixtures;
    if (fixtures !== undefined) for (const [k, v] of Object.entries(env)) env[k] = fillFixtures(v, fixtures.values);
    const input = fixtures === undefined ? golden : fillFixtureBytes(golden, fixtures.values);
    const scratch = mkdtempSync(join(tmpdir(), "omz-parity-frames-"));
    const home = join(scratch, "home");
    const config = join(scratch, "config");
    mkdirSync(home);
    mkdirSync(config);
    let run: StdioRun;
    try {
      run = await runStdio(resolved.argv, { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: config, ...commandEnv, ...env }, input, {
        timeoutSeconds: options.timeoutSeconds * 4,
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    scenarios++;
    frames += s.frames.length;
    const push = (f: Finding) => section.findings.push(f);
    if (run.spawnError !== undefined) {
      section.failure = `cannot start ${resolved.argv[0]}: ${run.spawnError}`;
      return section;
    }
    const urls = server.url !== undefined ? [server.url.replace(/\/+$/, "")] : [];
    const normalize: FrameNormalize = {
      urls,
      ...(server.apiKey !== undefined ? { apiKey: server.apiKey } : {}),
      ...(server.fingerprint !== undefined ? { fingerprint: server.fingerprint } : {}),
      ...(fixtures !== undefined ? { fixtures: fixturePairs(fixtures) } : {}),
      versions: [...options.versions, ...serverVersions(run.lines.map(parseOrText))],
    };
    const ctx: CompareContext = { scenario: s.id, normalize, push, strictWording: options.strictWording === true, ...(loaded.toolsList !== undefined ? { toolsList: loaded.toolsList } : {}) };
    const group = [s.id];
    if (run.timedOut) push({ severity: "error", group, field: "exit", message: `still running after ${options.timeoutSeconds * 4}s with stdin closed (killed)` });
    else if (run.exit !== s.exit) push({ severity: "error", group, field: "exit code", message: `golden ${s.exit}, actual ${run.exit ?? `signal ${run.signal}`}` });
    const stderr = normalizeString(run.stderr, normalize);
    if ((run.stderr === "") !== s.stderr_empty) {
      push({ severity: "error", group, field: "stderr", message: s.stderr_empty ? `golden empty, actual ${JSON.stringify(excerpt(stderr, 200))}` : `golden ${JSON.stringify(excerpt(s.stderr, 200))}, actual empty` });
    } else if (stderr !== s.stderr) {
      push({ severity: wordingSeverity, class: "wording", group, field: "stderr (wording)", message: `golden ${JSON.stringify(excerpt(s.stderr, 200))}, actual ${JSON.stringify(excerpt(stderr, 200))}` });
    }
    if (run.partialLastLine) push({ severity: "error", group, field: "stdout", message: "the last reply line has no newline" });
    const framesText = s.frames.map((f) => ({ n: f.n, sent: sentText(f), replies: f.replies }));
    replies += framesText.reduce((x, f) => x + f.replies.length, 0);
    matched += compareReplies(ctx, framesText, run.lines).matched;
  }
  section.stats = { scenarios, frames, "golden replies": replies, "replies matching": matched };
  return section;
}

/** Replays the HTTP scenarios against `<base>/mcp`. */
export async function checkHttp(loaded: LoadedGolden, target: string, server: Server, options: FramesOptions): Promise<Section> {
  const endpoint = mcpEndpoint(target);
  const section = newSection("mcp", `frames over HTTP: ${endpoint} vs golden/mcp-frames`);
  const wordingSeverity = options.strictWording === true ? "error" : "warning";
  const base = endpoint.replace(/\/mcp\/?$/, "");
  const values = placeholders({ ...server, url: base });
  let scenarios = 0;
  let frames = 0;
  let replies = 0;
  let matched = 0;
  const push = (f: Finding) => section.findings.push(f);
  const versions = [...options.versions];
  for (const s of loaded.golden.scenarios) {
    if (s.transport !== "http") continue;
    if (options.filter && !options.filter.test(s.id)) continue;
    const needsKey = s.frames.some((f) => Object.values(f.headers).some((v) => v.includes("<api_key>")));
    if (needsKey && server.apiKey === undefined) {
      section.skipped.push({ id: s.id, reason: "needs an API key: --token or --server-profile" });
      continue;
    }
    const use = scenarioUse(s, undefined, options.fixtures);
    if ("skip" in use) {
      section.skipped.push({ id: s.id, reason: use.skip });
      continue;
    }
    if ("problem" in use) {
      push({ severity: "error", group: [s.id], field: "fixtures", message: `could not run: ${use.problem}` });
      continue;
    }
    const fixtures = use.fixtures;
    scenarios++;
    for (const f of s.frames) {
      frames++;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(f.headers)) {
        const filled = fillPlaceholders(v, values) ?? v;
        headers[k] = fixtures === undefined ? filled : fillFixtures(filled, fixtures.values);
      }
      let run: HttpRun;
      try {
        run = await runHttpFrame(endpoint, fixtures === undefined ? f : withFixtures(f, fixtures), headers, options.http);
      } catch (error) {
        section.failure = (error as Error).message;
        section.stats = { scenarios, frames };
        return section;
      }
      const body = readBody(run.contentType, run.body);
      versions.push(...serverVersions(body.messages.map(parseOrText)));
      const normalize: FrameNormalize = {
        urls: [base],
        ...(server.apiKey !== undefined ? { apiKey: server.apiKey } : {}),
        ...(server.fingerprint !== undefined ? { fingerprint: server.fingerprint } : {}),
        ...(fixtures !== undefined ? { fixtures: fixturePairs(fixtures) } : {}),
        versions,
      };
      const label = f.method === "POST" ? sentText(f) : `${f.method} /mcp`;
      const group = [s.id, frameLabel(f.n, label)];
      const g = f.http;
      if (run.status !== g.status) push({ severity: "error", group, field: "HTTP status", message: `golden ${g.status}, actual ${run.status}` });
      if (run.contentType !== g.content_type) push({ severity: "error", group, field: "Content-Type", message: `golden ${g.content_type ?? "(none)"}, actual ${run.contentType ?? "(none)"}` });
      if (body.kind !== g.body_kind) push({ severity: "error", group, field: "body", message: `golden ${g.body_kind}, actual ${body.kind}${body.kind === "text" || body.kind === "json" ? ` ${JSON.stringify(excerpt(normalizeString(body.text, normalize)))}` : ""}` });
      if (run.sessionId !== (g.session_id === true)) push({ severity: "error", group, field: "Mcp-Session-Id", message: g.session_id ? "golden sent one, actual none" : "actual sent one, golden none" });
      if (g.body !== undefined && body.kind === g.body_kind) {
        const actualBody = normalizeString(body.text, normalize);
        if (g.body_kind === "json") {
          const raw: Diff[] = [];
          diffValues(parseOrText(g.body), parseOrText(actualBody), [], bodyProse, raw);
          const diffs = capped(raw);
          pushDiffs({ scenario: s.id, normalize, push, strictWording: options.strictWording === true }, group, "body", diffs);
        } else if (actualBody !== g.body) {
          push({ severity: wordingSeverity, class: "wording", group, field: "body (wording)", message: `golden ${JSON.stringify(excerpt(g.body, 200))}, actual ${JSON.stringify(excerpt(actualBody, 200))}` });
        }
      }
      replies += f.replies.length;
      const ctx: CompareContext = { scenario: s.id, normalize, push, strictWording: options.strictWording === true, ...(loaded.toolsList !== undefined ? { toolsList: loaded.toolsList } : {}) };
      matched += compareReplies(ctx, [{ n: f.n, sent: label, replies: f.replies }], body.messages).matched;
    }
  }
  section.stats = { scenarios, frames, "golden replies": replies, "replies matching": matched };
  return section;
}
