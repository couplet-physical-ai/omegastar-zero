// Replays golden/docs-bodies.json: malformed and mistyped JSON bodies sent to every docs route that reads one.
// The status and the error code are BEHAVIOUR.
// The replay needs a live server. It makes a space, a page and a comment first.
// A few bodies are valid for their route, so a copy, a move and some updates happen, as on v0.2.5.

import { request, type HttpOptions } from "./http.ts";
import { newSection, type Section } from "./report.ts";

export interface DocsBodyCase {
  route: string;
  body: string;
  status: number;
  code: string;
}

export interface DocsBodiesGolden {
  source: string;
  routes: string[];
  bodies: string[];
  cases: DocsBodyCase[];
}

/** The fixed id the golden used for a resource it did not create. */
export const UNKNOWN_ID = "0193f1d2-7c4e-7a1b-9f00-123456789abc";
/** v0.2.5 refused template creation to the setup admin's key, so {template} named no template. */
export const UNKNOWN_TEMPLATE = "0193f1d2-7c4e-7a1b-9f00-1234567890ab";

export function parseDocsBodies(text: string): DocsBodiesGolden {
  const doc = JSON.parse(text) as DocsBodiesGolden;
  if (!Array.isArray(doc.routes) || !Array.isArray(doc.bodies) || !Array.isArray(doc.cases)) throw new Error("not a docs-bodies golden");
  return doc;
}

/** The error code of an answer: `error.code` of a JSON body, else empty. */
export function errorCode(text: string): string {
  try {
    const value = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof value.error?.code === "string" ? value.error.code : "";
  } catch {
    return text.length > 0 ? `(text) ${text.slice(0, 60)}` : "";
  }
}

export function fillRoute(route: string, ids: Record<string, string>): { method: string; path: string } {
  const [method = "", template = ""] = route.split(" ");
  return { method, path: template.replaceAll(/\{(\w+)\}/g, (all, name: string) => ids[name] ?? all) };
}

async function send(base: string, method: string, path: string, body: string, http: HttpOptions): Promise<{ status: number; text: string }> {
  const res = await request(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body }, http);
  return { status: res.status, text: await res.text() };
}

async function make(base: string, path: string, body: unknown, http: HttpOptions): Promise<string> {
  const r = await send(base, "POST", path, JSON.stringify(body), http);
  if (r.status >= 300) throw new Error(`POST ${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return String((JSON.parse(r.text) as { id?: unknown }).id);
}

export async function checkDocsBodies(golden: DocsBodiesGolden, base: string, http: HttpOptions, goldenLabel: string): Promise<Section> {
  const root = base.replace(/\/+$/, "");
  const section = newSection("docs-bodies", `${root} vs ${goldenLabel}`);
  const ids: Record<string, string> = { unknown: UNKNOWN_ID, template: UNKNOWN_TEMPLATE };
  try {
    ids.space = `PB${Date.now().toString(36).toUpperCase().slice(-5)}`;
    await make(root, "/api/v1/docs/spaces", { key: ids.space, name: "Probe" }, http);
    ids.page = await make(root, "/api/v1/docs/pages", { space_key: ids.space, title: "Probe page" }, http);
    ids.comment = await make(root, `/api/v1/docs/pages/${ids.page}/comments`, { body: "c" }, http);
  } catch (error) {
    section.failure = `cannot make the probe's space, page and comment: ${(error as Error).message}`;
    return section;
  }
  let matched = 0;
  for (const c of golden.cases) {
    const { method, path } = fillRoute(c.route, ids);
    let got: { status: number; code: string };
    try {
      const r = await send(root, method, path, c.body, http);
      got = { status: r.status, code: errorCode(r.text) };
    } catch (error) {
      section.failure = `${c.route}: ${(error as Error).message}`;
      return section;
    }
    const group = [`${c.route} ${JSON.stringify(c.body)}`];
    if (got.status !== c.status) section.findings.push({ severity: "error", group, field: "status", golden: c.status, actual: got.status });
    else if (got.code !== c.code) section.findings.push({ severity: "error", group, field: "error code", golden: c.code, actual: got.code });
    else matched++;
  }
  section.stats = { cases: `${golden.cases.length} golden / ${matched} matching (${golden.routes.length} routes x ${golden.bodies.length} bodies)` };
  return section;
}
