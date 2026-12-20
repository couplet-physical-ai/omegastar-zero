// Replays golden/http-edges.json, request edge cases recorded from a live v0.2.5.
// JSON cases: the serde oracle and the docs ops fixture.
// Multipart cases come from the multipart corpus, sent to two upload routes, the docs attachments and a person's photo.
// The rest cover the /mcp Accept header and the web app's paths, byte ranges and content types.
// Status, error code and the recorded headers are BEHAVIOUR.
// Web cases need the server's web directory (OMZ_WEB_DIR) to hold golden.web_files, and --web-dir writes them there.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { request, type HttpOptions } from "./http.ts";
import { newSection, type Section } from "./report.ts";

export interface EdgeCase {
  id: string;
  /** The audit row this case belongs to (A1, A12, …). */
  row: string;
  method: string;
  /** Path with {page}, {space}, {me} filled in at replay time. */
  path: string;
  headers: Record<string, string>;
  /** The body bytes in base64; absent for no body. */
  body_b64?: string;
  /** Response headers whose value is compared. */
  compare_headers: string[];
  web?: true;
}

export interface EdgeAnswer {
  status: number;
  code: string;
  headers: Record<string, string | null>;
}

export interface EdgeGolden {
  source: string;
  /** Accepted differences: case id → reason. Their answer is recorded but not compared. */
  accepted: Record<string, string>;
  web_files: Record<string, string>;
  cases: (EdgeCase & { answer: EdgeAnswer })[];
}

export function errorCodeOf(text: string): string {
  try {
    const value = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof value.error?.code === "string" ? value.error.code : "";
  } catch {
    return "";
  }
}

export function fill(path: string, ids: Record<string, string>): string {
  return path.replaceAll(/\{(\w+)\}/g, (all, name: string) => ids[name] ?? all);
}

export function writeWebFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

async function call(base: string, c: EdgeCase, ids: Record<string, string>, http: HttpOptions): Promise<EdgeAnswer> {
  const init: RequestInit = { method: c.method, headers: c.headers };
  if (c.body_b64 !== undefined) init.body = Buffer.from(c.body_b64, "base64");
  const res = await request(`${base}${fill(c.path, ids)}`, init, http);
  const text = c.method === "HEAD" ? "" : await res.text();
  const headers: Record<string, string | null> = {};
  for (const h of c.compare_headers) headers[h] = res.headers.get(h);
  return { status: res.status, code: errorCodeOf(text), headers };
}

async function make(base: string, path: string, body: unknown, http: HttpOptions): Promise<string> {
  const res = await request(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, http);
  const text = await res.text();
  if (res.status >= 300) throw new Error(`POST ${path}: ${res.status} ${text.slice(0, 200)}`);
  return String((JSON.parse(text) as { id?: unknown }).id);
}

/** Makes the space and page the cases name, and finds the caller's own person id. */
export async function prepare(base: string, http: HttpOptions): Promise<Record<string, string>> {
  const space = `PE${Date.now().toString(36).toUpperCase().slice(-5)}`;
  await make(base, "/api/v1/docs/spaces", { key: space, name: "Edges" }, http);
  const page = await make(base, "/api/v1/docs/pages", { space_key: space, title: "Edges page" }, http);
  const res = await request(`${base}/api/me`, { method: "GET" }, http);
  const me = (await res.json()) as { id?: unknown; person?: { id?: unknown } };
  return { space, page, me: String(me.person?.id ?? me.id) };
}

/** Runs every case and returns the answers in order (the recorder and the checker share it). */
export async function answers(cases: EdgeCase[], base: string, http: HttpOptions, webReady: boolean): Promise<(EdgeAnswer | undefined)[]> {
  const root = base.replace(/\/+$/, "");
  const ids = await prepare(root, http);
  const out: (EdgeAnswer | undefined)[] = [];
  for (const c of cases) out.push(c.web === true && !webReady ? undefined : await call(root, c, ids, http));
  return out;
}

export async function checkHttpEdges(golden: EdgeGolden, base: string, http: HttpOptions, webDir: string | undefined, goldenLabel: string): Promise<Section> {
  const section = newSection("http-edges", `${base} vs ${goldenLabel}`);
  if (webDir !== undefined) writeWebFiles(webDir, golden.web_files);
  let got: (EdgeAnswer | undefined)[];
  try {
    got = await answers(golden.cases, base, http, webDir !== undefined);
  } catch (error) {
    section.failure = (error as Error).message;
    return section;
  }
  let matched = 0;
  let skipped = 0;
  let accepted = 0;
  golden.cases.forEach((c, i) => {
    const a = got[i];
    if (a === undefined) {
      skipped++;
      return;
    }
    const group = [`${c.row} ${c.id}: ${c.method} ${c.path}`];
    const reason = golden.accepted[c.id];
    const diffs: string[] = [];
    if (a.status !== c.answer.status) diffs.push(`status ${c.answer.status} → ${a.status}`);
    if (a.code !== c.answer.code) diffs.push(`error code ${c.answer.code || "(none)"} → ${a.code || "(none)"}`);
    for (const h of c.compare_headers) if (a.headers[h] !== c.answer.headers[h]) diffs.push(`${h} ${c.answer.headers[h]} → ${a.headers[h]}`);
    if (diffs.length === 0) matched++;
    else if (reason !== undefined) {
      accepted++;
      section.notes.push(`${group[0]}: accepted difference (${reason}): ${diffs.join("; ")}`);
    } else section.findings.push({ severity: "error", group, field: "answer", message: diffs.join("; ") });
  });
  if (skipped > 0) section.notes.push(`${skipped} web case(s) skipped: pass --web-dir <the server's OMZ_WEB_DIR>`);
  section.stats = { cases: `${golden.cases.length} golden / ${matched} matching / ${accepted} accepted differences / ${skipped} skipped` };
  return section;
}
