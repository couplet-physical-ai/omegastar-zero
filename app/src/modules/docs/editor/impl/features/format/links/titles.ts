// Page titles for links, through `services.unfurl` (one lookup per URL per editor; `fresh` asks again).
import type { DocServices, LinkPreview } from "../../../../types";
import { usableTitle } from "./url";

export interface TitleSource {
  resolve(href: string, opts?: { fresh?: boolean }): Promise<string | null>;
  /** The title already resolved for `href` (never fetches). */
  cached(href: string): string | null;
}

const MAX_CACHE = 500;

export function createTitleSource(services: () => DocServices | undefined): TitleSource {
  const done = new Map<string, string | null>();
  const pending = new Map<string, Promise<string | null>>();
  const remember = (href: string, title: string | null) => {
    if (done.size >= MAX_CACHE) done.delete(done.keys().next().value as string);
    done.set(href, title);
  };
  const fetchTitle = (href: string): Promise<string | null> => {
    const unfurl = services()?.unfurl;
    if (typeof unfurl !== "function") return Promise.resolve(null);
    let asked: Promise<LinkPreview | null>;
    try {
      asked = Promise.resolve(unfurl(href));
    } catch {
      asked = Promise.resolve(null);
    }
    const p = asked
      .then((preview) => usableTitle(preview, href))
      .catch(() => null)
      .then((title) => {
        pending.delete(href);
        remember(href, title);
        return title;
      });
    pending.set(href, p);
    return p;
  };
  return {
    resolve(href, opts) {
      if (!opts?.fresh && done.has(href)) return Promise.resolve(done.get(href) ?? null);
      return (!opts?.fresh && pending.get(href)) || fetchTitle(href);
    },
    cached: (href) => done.get(href) ?? null,
  };
}
