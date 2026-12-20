// Data some golden cases need on the server under test (golden/cli/fixtures.json).
// The checker makes these requests once per run, as the admin, before the first case or frame scenario that names one.
// Captured values fill `<fixture:NAME>`.
// They go into later requests, case args, env and files, and MCP frames.
// In the outputs of those cases, every captured value becomes `<fixture:NAME>` again.

import { readFileSync } from "node:fs";

import { unescape as unescapeToken } from "@swaggerexpert/json-pointer";

import { request, HttpError, type HttpOptions } from "./http.ts";
import { at, isObject, type Json } from "./json.ts";

/** The file next to golden/cli/index.json. */
export const FIXTURES_FILE = "fixtures.json";

/** `<fixture:NAME>`; a name is lower case letters, digits and underscores. */
const PLACEHOLDER = /<fixture:([a-z][a-z0-9_]*)>/g;

/** Captured values are ids. Shorter text could stand for anything in an output, so it is refused. */
export const MIN_VALUE_LENGTH = 8;

/** How often a request with wait_seconds asks again while the answer is 503. */
export const WAIT_STEP_MS = 3000;

/** One API request of the list: its captures name values of its JSON answer by JSON pointer. */
export interface FixtureRequest {
  method: string;
  path: string;
  body?: Json;
  /** Names of values in the answer; empty for a request made only for its effect (a personal space made on first read). */
  capture: Record<string, string>;
  /** Seconds to keep asking while the answer is 503: a part the server starts in the background, as the task engine. */
  wait_seconds?: number;
}

/** What the requests gave: a value or a failure reason per captured name. */
export interface FixtureResult {
  values: ReadonlyMap<string, string>;
  failures: ReadonlyMap<string, string>;
}

/** Every fixture name a text mentions as `<fixture:NAME>`. */
export function fixtureNames(text: string): Set<string> {
  return new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1] as string));
}

/** `text` with each `<fixture:NAME>` that has a value replaced by it; other placeholders stay. */
export function fillFixtures(text: string, values: ReadonlyMap<string, string>): string {
  return text.replace(PLACEHOLDER, (all, name: string) => values.get(name) ?? all);
}

/**
 * Bytes with the placeholders filled. Bytes that are not UTF-8 stay as they are: the text is read as latin1,
 * where every byte is one character, and each value goes in as its UTF-8 bytes.
 */
export function fillFixtureBytes(bytes: Uint8Array, values: ReadonlyMap<string, string>): Uint8Array {
  const text = Buffer.from(bytes).toString("latin1");
  if (!text.includes("<fixture:")) return bytes;
  const latin1 = new Map([...values].map(([k, v]) => [k, Buffer.from(v, "utf8").toString("latin1")] as const));
  return new Uint8Array(Buffer.from(fillFixtures(text, latin1), "latin1"));
}

/** [value, `<fixture:NAME>`] for normalization, the longest value first, so a value inside another never wins. */
export function fixturePairs(result: FixtureResult): [string, string][] {
  return [...result.values].map(([name, value]): [string, string] => [value, `<fixture:${name}>`]).toSorted((a, b) => b[0].length - a[0].length);
}

/** Why the named fixtures cannot be used (the first one that failed), or undefined when every one has a value. */
export function fixtureProblem(names: Iterable<string>, result: FixtureResult): string | undefined {
  for (const name of names) {
    if (result.values.has(name)) continue;
    const reason = result.failures.get(name) ?? `no request of ${FIXTURES_FILE} captures it`;
    return `fixture ${name}: ${reason}`;
  }
  return undefined;
}

/** Placeholders in a JSON value's strings (keys too). */
function namesIn(value: Json | undefined): Set<string> {
  return value === undefined ? new Set() : fixtureNames(JSON.stringify(value));
}

function fillJson(value: Json, values: ReadonlyMap<string, string>): Json {
  if (typeof value === "string") return fillFixtures(value, values);
  if (Array.isArray(value)) return value.map((v) => fillJson(v, values));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [fillFixtures(k, values), fillJson(v, values)]));
  return value;
}

/** A JSON pointer ("" or /a/b): its tokens, unescaped; undefined when it is not one. */
function pointerTokens(ptr: string): string[] | undefined {
  if (ptr === "") return [];
  if (!ptr.startsWith("/")) return undefined;
  return ptr.split("/").slice(1).map(unescapeToken);
}

/**
 * The requests of golden/cli/fixtures.json, checked: a method and an absolute API path, an optional JSON body,
 * and captures that name new values by JSON pointer. A request may use only names an earlier one captures.
 */
export function parseFixtures(value: unknown, where = FIXTURES_FILE): FixtureRequest[] {
  if (!Array.isArray(value)) throw new Error(`${where}: expected a list of requests`);
  const known = new Set<string>();
  return value.map((raw: unknown, i) => {
    const here = `${where}[${i}]`;
    if (!isObject(raw as Json)) throw new Error(`${here}: expected an object`);
    const r = raw as Record<string, Json>;
    if (typeof r.method !== "string" || !/^[A-Z]+$/.test(r.method)) throw new Error(`${here}.method: expected an HTTP method in upper case`);
    if (typeof r.path !== "string" || !r.path.startsWith("/")) throw new Error(`${here}.path: expected a path that starts with /`);
    if (!isObject(r.capture)) throw new Error(`${here}.capture: expected an object of name → JSON pointer`);
    const wait = r.wait_seconds;
    if (wait !== undefined && (typeof wait !== "number" || !Number.isInteger(wait) || wait < 1 || wait > 900)) throw new Error(`${here}.wait_seconds: expected whole seconds from 1 to 900`);
    for (const name of [...fixtureNames(r.path), ...namesIn(r.body)]) {
      if (!known.has(name)) throw new Error(`${here}: uses <fixture:${name}> before a request captures it`);
    }
    const capture: Record<string, string> = {};
    for (const [name, ptr] of Object.entries(r.capture)) {
      if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`${here}.capture: ${name} is not a fixture name (a-z, 0-9, _)`);
      if (known.has(name)) throw new Error(`${here}.capture: ${name} is captured twice`);
      if (typeof ptr !== "string" || pointerTokens(ptr) === undefined) throw new Error(`${here}.capture.${name}: expected a JSON pointer`);
      known.add(name);
      capture[name] = ptr;
    }
    return { method: r.method, path: r.path, ...(r.body !== undefined ? { body: r.body } : {}), capture, ...(typeof wait === "number" ? { wait_seconds: wait } : {}) };
  });
}

export function loadFixtures(file: string): FixtureRequest[] {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
  }
  return parseFixtures(value, file);
}

/** A result where every name the requests capture failed for the same reason. */
export function failedFixtures(requests: FixtureRequest[], reason: string): FixtureResult {
  return { values: new Map(), failures: new Map(requests.flatMap((r) => Object.keys(r.capture)).map((n) => [n, reason] as const)) };
}

/**
 * Makes the requests in order against `base` with `http`, the run's API key and certificate pin.
 * A request fails its captures when it cannot be sent, answers other than 2xx, or lacks a captured value.
 * A request that needs a failed value is not sent.
 * Once the server cannot be reached, the requests left fail with that reason.
 */
export async function runFixtures(requests: FixtureRequest[], base: string, http: HttpOptions): Promise<FixtureResult> {
  if (http.token === undefined || http.token === "") return failedFixtures(requests, "no API key to make it with (--token or --server-profile)");
  const values = new Map<string, string>();
  const failures = new Map<string, string>();
  const root = base.replace(/\/+$/, "");
  let unreachable: string | undefined;
  for (const r of requests) {
    const names = Object.keys(r.capture);
    const fail = (reason: string) => {
      for (const n of names) failures.set(n, reason);
    };
    if (unreachable !== undefined) {
      fail(unreachable);
      continue;
    }
    const need = [...fixtureNames(r.path), ...namesIn(r.body)].find((n) => !values.has(n));
    if (need !== undefined) {
      fail(`needs ${need}, which failed: ${failures.get(need) ?? "not captured"}`);
      continue;
    }
    const path = fillFixtures(r.path, values);
    const what = `${r.method} ${path}`;
    let status = 0;
    let text = "";
    try {
      const until = Date.now() + (r.wait_seconds ?? 0) * 1000;
      for (;;) {
        const response = await request(
          `${root}${path}`,
          {
            method: r.method,
            headers: { accept: "application/json", ...(r.body !== undefined ? { "content-type": "application/json" } : {}) },
            ...(r.body !== undefined ? { body: JSON.stringify(fillJson(r.body, values)) } : {}),
          },
          http,
        );
        status = response.status;
        text = await response.text();
        if (status !== 503 || Date.now() >= until) break;
        await Bun.sleep(Math.min(WAIT_STEP_MS, Math.max(0, until - Date.now())));
      }
    } catch (error) {
      unreachable = error instanceof HttpError ? error.message : `${what}: ${(error as Error).message}`;
      fail(unreachable);
      continue;
    }
    if (status < 200 || status > 299) {
      fail(`${what} answered ${status}: ${text.slice(0, 300)}`);
      continue;
    }
    let doc: Json;
    try {
      doc = JSON.parse(text) as Json;
    } catch {
      fail(`${what} did not answer JSON: ${text.slice(0, 200)}`);
      continue;
    }
    for (const [name, ptr] of Object.entries(r.capture)) {
      const value = at(doc, ptr);
      if (typeof value !== "string") failures.set(name, `${what}: ${ptr} of the answer is ${value === undefined ? "absent" : JSON.stringify(value)}, not a string`);
      else if (value.length < MIN_VALUE_LENGTH) failures.set(name, `${what}: ${ptr} of the answer is "${value}", shorter than ${MIN_VALUE_LENGTH} characters`);
      else values.set(name, value);
    }
  }
  return { values, failures };
}
