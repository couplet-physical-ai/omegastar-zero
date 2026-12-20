/**
 * Page to web preview: no card for login walls or unusable titles; the image re-checked and sized;
 * favicons never SVG or `data:`; same-site canonical only; image URLs not yet signed.
 * Every probe goes through the same SSRF policy as the page.
 */

import { logger, nowTimestamp } from "../../../core/index.ts";
import { sniff } from "../../../lib/docmodel/index.ts";
import { FetchError, type Fetched, MAX_IMAGE_BYTES, type Policy, Want, fetch, page as fetchPage } from "./fetch.ts";
import { tasks as unfurlTasks } from "../blocking_unfurl.ts";
import { pooled } from "../offload.ts";
import { asciiLower, type Head, type Icon, parseU32 } from "./html.ts";
import { type SafeUrl, resolve } from "./policy.ts";
import { loginWall, unusableTitle } from "./walls.ts";

const log = logger("omz_docs::unfurl::web");

/** The page budget: DNS, connect, TLS, reads, redirects and the probes. */
export const PAGE_TIMEOUT = 5_000; // ms
export const PROBE_TIMEOUT = 2_000; // ms
const MIN_PROBE_LEFT = 750; // ms
const MAX_SIDE = 20_000;

/** A public page's preview: public web data, cached across callers and signed per response. */
export interface WebPreview {
  canonical_url: string;
  kind: string;
  title: string;
  domain: string;
  summary: string | null;
  site_name: string | null;
  /** Checked absolute URL, not signed yet */
  image: string | null;
  image_width: number | null;
  image_height: number | null;
  /** Checked absolute URL, not signed yet */
  favicon: string | null;
  /** chrono's RFC 3339 text */
  fetched_at: string;
}

/** One deadline over the page and its probes, and the cap of each probe. */
export class Budget {
  constructor(
    /** A `performance.now()` instant */
    readonly deadline: number,
    /** ms */
    readonly probe: number,
  ) {}

  /** The routes' budget: 5 s for the page, at most 2 s per probe. */
  static page(): Budget {
    return new Budget(performance.now() + PAGE_TIMEOUT, PROBE_TIMEOUT);
  }

  /** A probe's own deadline, or `null` when too little of the page budget is left to try one. */
  probeUntil(): number | null {
    const left = Math.max(0, this.deadline - performance.now());
    return left >= MIN_PROBE_LEFT ? performance.now() + Math.min(left, this.probe) : null;
  }
}

/** Fetches `raw` under `policy` and builds its preview; `null` means a plain link. */
export async function preview(
  policy: Policy,
  raw: string,
  blocked: readonly string[],
  budget: Budget,
): Promise<WebPreview | null> {
  let fetched: Fetched;
  try {
    fetched = await fetchPage(policy, raw, blocked, budget.deadline);
  } catch (error) {
    if (error instanceof FetchError) {
      log.debug("docs: unfurl refused", { error: debugName(error) });
    } else {
      // Unreachable: the fetcher throws only FetchError (no signal is passed here). A defect still answers a plain
      // link, as a card never fails a route.
      log.warn("docs: unfurl failed", { error });
    }
    return null;
  }
  return build(policy, fetched, blocked, budget);
}

// `FetchError`'s `Debug`: `Timeout`, `Status(404)`.
function debugName(error: FetchError): string {
  return error.kind === "Status" ? `Status(${error.status ?? 0})` : error.kind;
}

async function build(
  policy: Policy,
  fetched: Fetched,
  blocked: readonly string[],
  budget: Budget,
): Promise<WebPreview | null> {
  if (loginWall(fetched.url)) return null;
  // A large head takes the scanner up to hundreds of milliseconds: the blocking pool reads it.
  const head = await pooled(unfurlTasks, "unfurlHead", fetched.body.byteLength, { body: fetched.body });
  const title = head.title !== null && !unusableTitle(head.title) ? head.title : null;
  if (title === null) return null;
  const base = fetched.url.url;
  const domain = fetched.url.domain();
  const [image, imageWidth, imageHeight] = await sizedImage(policy, head, base, blocked, budget);
  const favicon = await faviconOf(policy, head, fetched.url, blocked, budget);
  const summary = head.description !== null && asciiLower(head.description) !== asciiLower(title) ? head.description : null;
  return {
    canonical_url: canonical(head, fetched.url, blocked),
    kind: kind(head.og_type),
    title,
    domain,
    summary,
    site_name: head.site_name !== null && !namesDomain(head.site_name, domain) ? head.site_name : null,
    image,
    image_width: imageWidth,
    image_height: imageHeight,
    favicon,
    fetched_at: nowTimestamp(),
  };
}

/** Exported for tests. */
export function namesDomain(site: string, domain: string): boolean {
  const s = site.toLowerCase();
  return s === domain || (s.startsWith("www.") && s.slice(4) === domain);
}

function canonical(head: Head, at: SafeUrl, blocked: readonly string[]): string {
  const c = head.canonical === null ? null : resolve(head.canonical, at.url, blocked);
  return c !== null && sameSite(c.domain(), at.domain()) ? c.key : at.key;
}

/** Exported for tests. */
export function sameSite(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** The card kind from `og:type`. */
export function kind(ogType: string | null): string {
  if (ogType === null) return "website";
  const t = asciiLower(ogType);
  if (t.startsWith("video")) return "video";
  if (t === "article" || t === "blog" || t === "news") return "article";
  if (t === "profile") return "profile";
  return "website";
}

type Sized = [string | null, number | null, number | null];

async function sizedImage(
  policy: Policy,
  head: Head,
  base: URL,
  blocked: readonly string[],
  budget: Budget,
): Promise<Sized> {
  const img = head.image === null ? null : resolve(head.image, base, blocked);
  if (img === null || asciiLower(img.url.pathname).endsWith(".svg")) {
    return [null, null, null];
  }
  const w = dimension(head.image_width);
  const h = dimension(head.image_height);
  if (w !== null && h !== null) return [img.key, w, h];
  const found = await probeSize(policy, img.key, blocked, budget);
  switch (found.kind) {
    case "Size":
      return [img.key, found.width, found.height];
    case "Unknown":
      return [img.key, null, null];
    case "Drop":
      return [null, null, null];
  }
}

/** Exported for tests. */
export function dimension(v: string | null): number | null {
  if (v === null) return null;
  const lowered = asciiLower(v.trim());
  const t = lowered.endsWith("px") ? lowered.slice(0, -2) : lowered;
  if (t === "" || !/^[0-9]+$/.test(t)) return null;
  const n = parseU32(t);
  return n !== null && n >= 1 && n <= MAX_SIDE ? n : null;
}

type Probe = { kind: "Size"; width: number; height: number } | { kind: "Unknown" } | { kind: "Drop" };

// Reads the image's first bytes for its size: a refusal or a non-image drops it, a slow host keeps it unsized.
async function probeSize(policy: Policy, url: string, blocked: readonly string[], budget: Budget): Promise<Probe> {
  const until = budget.probeUntil();
  if (until === null) return { kind: "Unknown" };
  try {
    return await sized(await fetch(policy, url, blocked, Want.PROBE, until));
  } catch (error) {
    if (!(error instanceof FetchError)) {
      // Unreachable: the fetcher throws only FetchError.
      log.warn("docs: unfurl probe failed", { error });
      return { kind: "Drop" };
    }
    return error.isTimeout() ? { kind: "Unknown" } : { kind: "Drop" };
  }
}

async function sized(f: Fetched): Promise<Probe> {
  const imageKind = await sniff.sniffKind(f.body);
  const tooBig = f.content_length !== null && f.content_length > MAX_IMAGE_BYTES;
  if (imageKind === sniff.ImageKind.None || tooBig) return { kind: "Drop" };
  const size = sniff.dimensions(f.body, imageKind);
  return size === undefined ? { kind: "Unknown" } : { kind: "Size", width: size[0], height: size[1] };
}

// The best declared raster icon, else `/favicon.ico` when it really is an image (it 404s often), else none.
async function faviconOf(
  policy: Policy,
  head: Head,
  at: SafeUrl,
  blocked: readonly string[],
  budget: Budget,
): Promise<string | null> {
  // `max_by_key` over the icons reversed keeps the last maximum, so the first such icon in document order wins.
  let best: { score: number; url: SafeUrl } | null = null;
  for (const icon of head.icons.toReversed()) {
    const score = iconScore(icon);
    if (score === null) continue;
    const url = resolve(icon.href, at.url, blocked);
    if (url === null) continue;
    if (best === null || score >= best.score) best = { score, url };
  }
  if (best !== null) return best.url.key;
  const fallback = resolve("/favicon.ico", at.url, blocked);
  if (fallback === null) return null;
  const until = budget.probeUntil();
  if (until === null) return null;
  try {
    const found = await sized(await fetch(policy, fallback.key, blocked, Want.PROBE, until));
    return found.kind === "Size" || found.kind === "Unknown" ? fallback.key : null;
  } catch (error) {
    if (!(error instanceof FetchError)) log.warn("docs: unfurl probe failed", { error });
    return null;
  }
}

/** Exported for tests: higher is better; `null` is unusable (SVG or `data:`). Apple touch icons, then 32-192 px, then PNG. */
export function iconScore(i: Icon): number | null {
  const href = asciiLower(i.href);
  const path = href.split(/[?#]/)[0] ?? "";
  if (i.kind.includes("svg") || extension(path, "svg") || href.startsWith("data:")) {
    return null;
  }
  const sides = i.sizes
    .split(/\s+/)
    .filter((s) => s !== "")
    .map(side)
    .filter((n): n is number => n !== null);
  const biggest = sides.length === 0 ? 0 : Math.max(...sides);
  if (i.rel.some((r) => r.startsWith("apple-touch-icon"))) {
    return 300 + (biggest === 0 ? 180 : Math.min(biggest, 180));
  }
  return sizedScore(biggest, i.kind.includes("png") || extension(path, "png") ? "Png" : "Other");
}

// `path` (already lower-cased) ends in `.ext`.
function extension(path: string, ext: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && path.slice(dot + 1) === ext;
}

function sizedScore(biggest: number, type: "Png" | "Other"): number {
  if (biggest >= 32 && biggest <= 192) return 200 + biggest;
  if (biggest === 0) return type === "Png" ? 150 : 50;
  return 100 + Math.min(biggest, 31);
}

/** Exported for tests: the smaller side of a `WxH` size. */
export function side(size: string): number | null {
  const x = size.indexOf("x");
  if (x < 0) return null;
  const w = parseU32(size.slice(0, x));
  const h = parseU32(size.slice(x + 1));
  return w === null || h === null ? null : Math.min(w, h);
}
