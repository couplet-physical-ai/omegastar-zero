// External images reach a page only through the server's signed proxy (API.md: POST /unfurl/sign, GET
// /unfurl/image): never a request to a third-party origin. Signing is batched per tick, cached for the session.

import { asConnectError } from "../host/connect";
import { docs } from "./store";

/** Per request (API.md: ≤ 100 urls) and the session cache's size. */
const BATCH = 100;
const KEEP = 1000;
/** A failed request (not a refusal) may be asked again after this long. */
const RETRY_MS = 60_000;

const signed = new Map<string, string | null>();
const failedAt = new Map<string, number>();
const queue = new Set<string>();
const subs = new Set<() => void>();
let scheduled = false;
let version = 0;
/** This server has no image proxy (the sign route is missing or off): external images stay links, unasked. */
let proxyOff = false;
const isProxyOff = (e: unknown) => [404, 501, 503].includes(asConnectError(e).status);

const isRemote = (src: string) => /^https?:\/\//i.test(src);

/** A same-origin path for `src` when it needs no signing (relative, or an absolute URL on this origin). */
function ownPath(src: string): string | null {
  if (src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/\\")) return src;
  try {
    const u = new URL(src);
    return typeof location !== "undefined" && u.origin === location.origin ? `${u.pathname}${u.search}` : null;
  } catch {
    return null;
  }
}

function remember(src: string, path: string | null) {
  signed.delete(src);
  signed.set(src, path);
  while (signed.size > KEEP) signed.delete(signed.keys().next().value as string);
}

/** Paths the page itself already brought (`Page.images`). */
export function seedSigned(images: Record<string, string> | undefined) {
  for (const [src, path] of Object.entries(images ?? {})) if (ownPath(path)) remember(src, path);
}

/** The same-origin address to draw `src` from, or null (not yet signed, refused, or not an image URL). */
export function imageSrc(src: string): string | null {
  const own = ownPath(src);
  if (own) return own;
  if (!isRemote(src) || proxyOff) return null;
  if (signed.has(src)) return signed.get(src) ?? null;
  const failed = failedAt.get(src);
  if (failed === undefined || Date.now() - failed > RETRY_MS) ask(src);
  return null;
}

function ask(src: string) {
  queue.add(src);
  if (scheduled) return;
  scheduled = true;
  setTimeout(flush, 0);
}

async function flush() {
  scheduled = false;
  const urls = [...queue].slice(0, BATCH);
  for (const u of urls) queue.delete(u);
  if (queue.size) ask([...queue][0]!);
  if (!urls.length) return;
  try {
    const r = await docs().signImages(urls);
    for (const u of urls) remember(u, r.urls[u] && ownPath(r.urls[u]!) ? r.urls[u]! : null);
    for (const u of urls) failedAt.delete(u);
  } catch (e) {
    if (isProxyOff(e)) return void (proxyOff = true);
    const now = Date.now();
    for (const u of urls) failedAt.set(u, now);
    return;
  }
  version++;
  for (const f of Array.from(subs)) f();
}

/** Called once per signed batch (the editor re-reads fileUrl then). */
export function subscribeSigned(fn: () => void): () => void {
  subs.add(fn);
  return () => void subs.delete(fn);
}

export const signedVersion = () => version;

/** Tests: forget everything. */
export function resetSigned() {
  signed.clear();
  failedAt.clear();
  queue.clear();
  scheduled = false;
  proxyOff = false;
}
