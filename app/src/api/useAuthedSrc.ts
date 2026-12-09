import { useEffect, useState } from "react";

import { api } from "./client";

const isDirect = (src: string): boolean => /^(data:|blob:|https?:)/.test(src);

/**
 * A `src` for `<img>` and friends that works with the session: the path itself on the web,
 * an object URL fetched through the pinned client in the desktop app. Absolute URLs pass through.
 */
export function useAuthedSrc(path?: string | null): string | undefined {
  const [loaded, setLoaded] = useState<{ path: string; url: string } | null>(null);
  const direct = !path || isDirect(path) || !api.needsBlobUrl();
  useEffect(() => {
    if (direct || !path) return undefined;
    let live = true;
    api.blobUrl(path).then(
      (url) => live && setLoaded({ path, url }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [path, direct]);
  if (!path) return undefined;
  if (direct) return isDirect(path) ? path : api.url(path);
  return loaded?.path === path ? loaded.url : undefined;
}
