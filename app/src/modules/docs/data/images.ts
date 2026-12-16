// Image addresses for the editor. This server has no image proxy, so an external image is never fetched through it
// and never asked about: only same-origin paths (attachments, page files, paths a page brought) are drawn.

const KEEP = 1000;

const known = new Map<string, string>();
const subs = new Set<() => void>();

/** A same-origin path for `src`: relative, or an absolute URL on this origin. */
function ownPath(src: string): string | null {
  if (src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/\\")) return src;
  try {
    const u = new URL(src);
    return typeof location !== "undefined" && u.origin === location.origin ? `${u.pathname}${u.search}` : null;
  } catch {
    return null;
  }
}

function remember(src: string, path: string) {
  known.delete(src);
  known.set(src, path);
  while (known.size > KEEP) known.delete(known.keys().next().value as string);
}

/** Same-origin paths the page itself brought (`Page.images`). */
export function seedSigned(images: Record<string, string> | undefined) {
  for (const [src, path] of Object.entries(images ?? {})) if (ownPath(path)) remember(src, path);
}

/** The same-origin address to draw `src` from, or null: an external image stays a link. */
export function imageSrc(src: string): string | null {
  return ownPath(src) ?? known.get(src) ?? null;
}

/** Called when an address changes. None does without a proxy; the editor still subscribes. */
export function subscribeSigned(fn: () => void): () => void {
  subs.add(fn);
  return () => void subs.delete(fn);
}

/** Tests: forget everything. */
export function resetSigned() {
  known.clear();
}
