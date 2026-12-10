import { useEffect, useState } from "react";

import { api } from "./client";

/** Waits before each new try of a file that failed to load: a server that is still starting, a dropped request. */
export const RETRY_MS: readonly number[] = [1000, 3000, 10000];

const isDirect = (src: string): boolean => /^(data:|blob:|https?:)/.test(src);

/** The server path of `src` when a module built a full `api.url(...)` for it; anything else unchanged. */
function serverPath(src: string): string {
  const base = api.url("");
  return base && src.startsWith(`${base}/`) ? src.slice(base.length) : src;
}

/**
 * A `src` for `<img>` and friends that works with the session: the path itself on the web,
 * an object URL fetched through the pinned client in the desktop app. Full URLs to the server count as its paths;
 * other absolute URLs pass through.
 */
export function useAuthedSrc(src?: string | null): string | undefined {
  const path = src ? serverPath(src) : src;
  const [loaded, setLoaded] = useState<{ path: string; url: string } | null>(null);
  const [failed, setFailed] = useState<{ path: string; tries: number } | null>(null);
  const tries = failed && failed.path === path ? failed.tries : 0;
  const direct = !path || isDirect(path) || !api.needsBlobUrl();
  useEffect(() => {
    if (direct || !path) return undefined;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retry = () => live && setFailed({ path, tries: tries + 1 });
    const load = () =>
      api.blobUrl(path).then(
        (url) => live && setLoaded({ path, url }),
        () => {
          const wait = RETRY_MS[tries];
          if (live && wait !== undefined) timer = setTimeout(retry, wait);
        },
      );
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [path, direct, tries]);
  if (!path) return undefined;
  if (direct) return isDirect(path) ? path : api.url(path);
  return loaded?.path === path ? loaded.url : undefined;
}
