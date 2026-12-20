/**
 * Link cards and the image proxy. Public pages are previewed under the SSRF policy and cached; links into this
 * server are answered from the database for this caller and never fetched. Preview images and favicons come
 * back as signed same-origin proxy paths, and the proxy fetches only what this server signed. The card routes
 * always answer 200 (`null` means a plain link); the image route answers bytes or an error.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  compareUtf8,
  jsonBody,
  jsonResponse,
  jsonText,
  logger,
  nowTimestamp,
  type OmzEnv,
  OmzError,
  queryParams,
  serde,
} from "../../../core/index.ts";

import { Caller } from "../caller.ts";
import { page as aclPage } from "../db/acl.ts";
import { parseUuid } from "../http.ts";
import * as batch from "./batch.ts";
import { type Reach, caches } from "./cache.ts";
import * as fetch from "./fetch.ts";
import type { Image, Policy } from "./fetch.ts";
import { SUMMARY_CHARS, TITLE_CHARS, clip } from "./html.ts";
import * as urlPolicy from "./policy.ts";
import { unfurlQuery } from "./query.ts";
import * as sign from "./sign.ts";
import * as webMod from "./web.ts";
import type { WebPreview } from "./web.ts";

export type { UnfurlQuery } from "./query.ts";
export * as cache from "./cache.ts";
export * as fetch from "./fetch.ts";
export * as html from "./html.ts";
export * as policy from "./policy.ts";
export * as sign from "./sign.ts";
export * as walls from "./walls.ts";

/** Longer `?url=` values answer `null`. */
export const MAX_UNFURL_URL = 8192;
/** Cache-missing page fetches per person per minute (over: `null`, not cached). */
export const FETCHES_PER_MINUTE = 60;
/** Image fetches per person per minute (over: 429 `docs_rate_limited`). */
export const IMAGE_FETCHES_PER_MINUTE = 300;
/** Entries one batch or sign call may carry, and distinct URLs one batch may fetch. */
export const MAX_BATCH = 100;
export const MAX_DISTINCT = 20;
export const BATCH_DEADLINE = 5500; // ms
export const BATCH_CONCURRENCY = 6;
export const IMAGE_TIMEOUT = 5000; // ms
const DOCS_LABEL = "Docs";
const log = logger("omz_docs::unfurl");

/** The policy every route uses; nothing in config or a request can pick another. */
const PUBLIC: Policy = { kind: "Public" };

export type Provider = "web" | "docs";
export const Provider = {
  Web: "web",
  Docs: "docs",
} as const satisfies Record<string, Provider>;

/** A link card. Keys in the Rust struct's field order (its JSON order). */
export interface LinkPreview {
  url: string;
  canonical_url: string;
  provider: Provider;
  provider_label: string;
  kind: string;
  title: string | null;
  summary: string | null;
  /** A signed same-origin proxy path (`/api/v1/docs/unfurl/image?u=…&sig=…`) */
  image: string | null;
  /** A signed same-origin proxy path */
  favicon_url: string | null;
  image_width: number | null;
  image_height: number | null;
  site_name: string | null;
  fetched_at: string;
  /** An internal link you cannot open: no title is given */
  restricted: boolean;
  /** The page, when the link is to a page you can view */
  page_id: string | null;
}

/** Links to preview or sign. */
export interface UrlsIn {
  /** At most 100 entries */
  urls: string[];
}

/** `struct UrlsIn`. */
export const URLS_IN = serde(z.object({ urls: z.array(z.string()) }), { name: "UrlsIn" });

export interface BatchOut {
  /** Keyed by each URL exactly as sent, in UTF-8 byte order; null means render a plain link */
  previews: Map<string, LinkPreview | null>;
}

export interface SignOut {
  /** Keyed by each URL exactly as sent, in UTF-8 byte order; null means the URL policy refused it */
  urls: Map<string, string | null>;
}

export interface ImageQuery {
  /** The image URL exactly as signed */
  u: string | null;
  /** Its signature */
  sig: string | null;
}

/** `struct ImageQuery`. */
export const IMAGE_QUERY = serde(z.object({ u: z.string().nullish(), sig: z.string().nullish() }), {
  name: "ImageQuery",
}).transform((q): ImageQuery => ({ u: q.u ?? null, sig: q.sig ?? null }));

/** A `BTreeMap<String, _>` as serde_json writes it: keys in byte order (JS objects would hoist integer keys). */
export function mapJson(map: Map<string, unknown>): string {
  const keys = [...map.keys()].toSorted(compareUtf8);
  return `{${keys.map((k) => `${jsonText(k)}:${jsonText(map.get(k) ?? null)}`).join(",")}}`;
}

function jsonReply(body: string, cache: string): Response {
  return new Response(body, {
    status: 200,
    headers: [
      ["cache-control", cache],
      ["content-type", "application/json"],
    ],
  });
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/unfurl", (c) => unfurlGet(c, state));
  app.post("/api/v1/docs/unfurl/batch", (c) => unfurlBatch(c, state));
  app.post("/api/v1/docs/unfurl/sign", (c) => unfurlSign(c, state));
  app.get("/api/v1/docs/unfurl/image", (c) => unfurlImage(c, state));
  return app;
}

/**
 * `GET /api/v1/docs/unfurl` (`docs.unfurl`): the card, or null for a plain link.
 * The request signal cancels database reads when the client disconnects. Shared page fetches continue running.
 */
export async function unfurlGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const query = unfurlQuery(c);
  caller.read();
  const preview = await one(state, caller, PUBLIC, query.url ?? "", c.req.raw.signal);
  const cache = preview !== null ? "private, max-age=300" : "private, max-age=60";
  return jsonResponse(preview, 200, { "cache-control": cache });
}

/** `POST /api/v1/docs/unfurl/batch` (`docs.unfurl_batch`). */
export async function unfurlBatch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const body: UrlsIn = await jsonBody(c, URLS_IN);
  caller.read();
  const out = await batchWith(state, caller, PUBLIC, body.urls, c.req.raw.signal);
  return jsonReply(`{"previews":${mapJson(out.previews)}}`, "private, no-store");
}

/** `POST /api/v1/docs/unfurl/sign` (`docs.unfurl_sign`). */
export async function unfurlSign(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const body: UrlsIn = await jsonBody(c, URLS_IN);
  caller.read();
  const out = await signAll(state, body.urls);
  return new Response(`{"urls":${mapJson(out.urls)}}`, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** `GET /api/v1/docs/unfurl/image` (`docs.unfurl_image`): the bytes, or a 404, or a 429 with `Retry-After: 60`. */
export async function unfurlImage(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const query: ImageQuery = queryParams(c, IMAGE_QUERY);
  caller.read();
  let image: Image;
  try {
    image = await imageWith(state, caller, PUBLIC, query, IMAGE_FETCHES_PER_MINUTE, c.req.raw.signal);
  } catch (error) {
    if (error instanceof OmzError && error.kind === "domain" && error.status() === 429) {
      const reply = error.toResponse();
      // `(headers, error).into_response()`: the error's response with `Retry-After` added.
      reply.headers.set("retry-after", "60");
      return reply;
    }
    throw error;
  }
  return imageReply(image);
}

/**
 * The card for `raw` as `caller` sees it, fetching under `policy` through the shared cache.
 * An abort signal cancels the caller's work. Shared page fetches continue running.
 */
export async function one(
  state: AppState,
  caller: Caller,
  policy: Policy,
  raw: string,
  signal?: AbortSignal,
): Promise<LinkPreview | null> {
  return await previewFor(state, caller, policy, raw, signal);
}

/** `state.config().domain` as `Option<String>`. */
export function configDomain(state: AppState): string | null {
  return state.config().domain ?? null;
}

/** `str::len`: UTF-8 bytes. */
export function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

export async function previewFor(
  state: AppState,
  caller: Caller,
  policy: Policy,
  rawIn: string,
  signal?: AbortSignal,
): Promise<LinkPreview | null> {
  const raw = rawIn.trim();
  if (raw.length === 0 || utf8Length(raw) > MAX_UNFURL_URL) {
    return null;
  }
  const domain = configDomain(state);
  const link = internal(domain, raw);
  if (link !== null) {
    return link.page !== null ? await doc(state, caller, raw, link.page, signal) : null;
  }
  const blocked: string[] = domain !== null ? [domain] : [];
  const safe = urlPolicy.check(raw, blocked);
  if (safe === null) {
    return null;
  }
  const reach: Reach = { policy, blocked };
  const found = await caches(state).webPreview(safe, reach, caller.personId(), FETCHES_PER_MINUTE, signal);
  if (found === null) {
    return null;
  }
  const key = await sign.key(state);
  return card(raw, found, key);
}

/** The cards for a batch of links, keyed by each URL as sent. */
export async function batchWith(
  state: AppState,
  caller: Caller,
  policy: Policy,
  urls: string[],
  signal?: AbortSignal,
): Promise<BatchOut> {
  const found = await batch.previews(state, caller, policy, batch.distinct(urls), signal);
  const previews = new Map<string, LinkPreview | null>();
  for (const u of urls) {
    previews.set(u, found.get(u) ?? null);
  }
  return { previews: sortedMap(previews) };
}

function sortedMap<V>(map: Map<string, V>): Map<string, V> {
  return new Map([...map.entries()].toSorted(([a], [b]) => compareUtf8(a, b)));
}

/** Signed proxy paths for external image URLs (null where the policy refuses one). */
export async function signAll(state: AppState, urls: string[]): Promise<SignOut> {
  if (urls.length > MAX_BATCH) {
    throw batch.tooMany(`at most ${MAX_BATCH} urls`);
  }
  const key = await sign.key(state);
  const domain = configDomain(state);
  const blocked: string[] = domain !== null ? [domain] : [];
  const out = new Map<string, string | null>();
  for (const u of urls) {
    out.set(u, sign.signUrl(key, u, blocked));
  }
  return { urls: sortedMap(out) };
}

/**
 * The image behind a signed path, fetched under `policy` with `limit` uncached fetches per person per minute.
 * A bad signature, a refused URL, a failed fetch and a non-image are one 404. `signal` cancels the fetch (nothing
 * is remembered then), as dropping the Rust future did.
 */
export async function imageWith(
  state: AppState,
  caller: Caller,
  policy: Policy,
  query: ImageQuery,
  limit: number,
  signal?: AbortSignal,
): Promise<Image> {
  const key = await sign.key(state);
  const [u, sig] = [query.u ?? "", query.sig ?? ""];
  if (!sign.verify(key, u, sig)) {
    throw imageMissing();
  }
  const store = caches(state);
  const hit = store.cachedImage(u);
  if (hit !== undefined) {
    if (hit === null) {
      throw imageMissing();
    }
    return hit;
  }
  if (!store.allowImage(caller.personId(), limit)) {
    throw rateLimited();
  }
  const domain = configDomain(state);
  const blocked: string[] = domain !== null ? [domain] : [];
  let image: Image;
  try {
    image = await fetch.image(policy, u, blocked, performance.now() + IMAGE_TIMEOUT, signal);
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason;
    log.debug("docs: proxy image refused", { error: debugOf(error) });
    if (!isTimeout(error)) {
      store.remember(u, null);
    }
    throw imageMissing();
  }
  store.remember(u, image);
  return image;
}

// `?error`: the FetchError variant as Rust's Debug wrote it (a fetch throws nothing else).
function debugOf(error: unknown): string {
  if (error instanceof fetch.FetchError) {
    return error.kind === "Status" ? `Status(${error.status ?? 0})` : error.kind;
  }
  return String(error);
}

// `FetchError::is_timeout`.
function isTimeout(error: unknown): boolean {
  return error instanceof fetch.FetchError && error.isTimeout();
}

/** A postgres.js query cancelled when `signal` aborts (a dropped sqlx future); it then rejects with the reason. */
async function cancellable<T>(query: PromiseLike<T> & { cancel(): unknown }, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return await query;
  const onAbort = (): void => {
    query.cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await query;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The image with headers that keep it inert: the sniffed type, `nosniff`, no scripts, same-origin only. */
export function imageReply(image: Image): Response {
  return new Response(image.bytes, {
    status: 200,
    headers: [
      ["content-type", image.mime()],
      ["cache-control", "private, max-age=86400, immutable"],
      ["x-content-type-options", "nosniff"],
      ["content-security-policy", "default-src 'none'"],
      ["cross-origin-resource-policy", "same-origin"],
      ["referrer-policy", "no-referrer"],
    ],
  });
}

/** One 404 for every image the proxy will not serve. */
export function imageMissing(): OmzError {
  return OmzError.notFound("image");
}

/** Past the per-person image budget. */
export function rateLimited(): OmzError {
  return OmzError.domain(
    429,
    "docs_rate_limited",
    "too many link-preview image fetches in the last minute",
    "Wait for Retry-After (60 s) and load the image again.",
  );
}

/** Rust `Some(link)` of [`internal`]: `page` null means internal but not a page. */
export interface Internal {
  page: string | null;
}

const asciiLowerCase = (s: string): string => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLowerCase(a) === asciiLowerCase(b);
}

/** `null`: not a link into this server. `{ page: null }`: internal but not a page. */
export function internal(domain: string | null, raw: string): Internal | null {
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return { page: pageIn(raw) };
  }
  let link: URL;
  try {
    link = new URL(raw);
  } catch {
    return null;
  }
  const host = link.hostname;
  if (host === "") {
    return null;
  }
  const ours = domain !== null && eqIgnoreAsciiCase(host, domain);
  return ours ? { page: pageIn(link.pathname) } : null;
}

function pageIn(path: string): string | null {
  const cut = path.search(/[?#]/);
  const head = cut === -1 ? path : path.slice(0, cut);
  const segments = head.split("/").filter((s) => s.length > 0);
  let id: string | undefined;
  if (segments.length >= 4 && segments[0] === "app" && segments[1] === "docs") {
    id = segments[3];
  } else if (segments.length >= 3 && segments[0] === "docs") {
    id = segments[2];
  } else if (segments.length === 2 && segments[0] === "d") {
    id = segments[1];
  }
  if (id === undefined) {
    return null;
  }
  const parsed = parseUuid(id);
  return parsed.ok ? parsed.uuid : null;
}

async function doc(
  state: AppState,
  caller: Caller,
  raw: string,
  page: string,
  signal?: AbortSignal,
): Promise<LinkPreview> {
  signal?.throwIfAborted();
  const preview: LinkPreview = {
    url: raw,
    canonical_url: `/d/${page}`,
    provider: Provider.Docs,
    provider_label: DOCS_LABEL,
    kind: "page",
    title: null,
    summary: null,
    image: null,
    favicon_url: null,
    image_width: null,
    image_height: null,
    site_name: DOCS_LABEL,
    fetched_at: nowTimestamp(),
    restricted: true,
    page_id: null,
  };
  try {
    await aclPage(state, caller, page, signal);
  } catch {
    if (signal?.aborted === true) throw signal.reason;
    return preview;
  }
  const sql = state.db().sql;
  signal?.throwIfAborted();
  const rows = await cancellable(
    sql.unsafe("SELECT title, coalesce(content_text, '') FROM omz.docs_pages WHERE id = $1", [page]).values(),
    signal,
  );
  const row = rows[0];
  if (row !== undefined) {
    const [title, text] = row as unknown as [string, string];
    preview.title = clip(title, TITLE_CHARS);
    const summary = clip(text, SUMMARY_CHARS);
    preview.summary = summary.length > 0 ? summary : null;
    preview.restricted = false;
    preview.page_id = page;
  }
  return preview;
}

/** The card of a public page, uncached and without images, or `null` (refused, failed, or nothing to show). */
export async function web(policy: Policy, raw: string, blocked: string[]): Promise<LinkPreview | null> {
  const found = await webMod.preview(policy, raw, blocked, webMod.Budget.page());
  if (found === null) {
    return null;
  }
  return card(raw, found, null);
}

// The preview re-bound to the URL as sent, its image and favicon signed now (none without a key).
function card(raw: string, found: WebPreview, key: sign.Key | null): LinkPreview {
  const signed = (u: string | null): string | null =>
    key !== null && u !== null ? sign.proxied(key, u) : null;
  const image = signed(found.image);
  return {
    url: raw,
    canonical_url: found.canonical_url,
    provider: Provider.Web,
    provider_label: found.domain,
    kind: found.kind,
    title: found.title,
    summary: found.summary,
    image,
    favicon_url: signed(found.favicon),
    image_width: image !== null ? found.image_width : null,
    image_height: image !== null ? found.image_height : null,
    site_name: found.site_name,
    fetched_at: found.fetched_at,
    restricted: false,
    page_id: null,
  };
}
