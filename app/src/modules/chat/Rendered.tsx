import { type MouseEvent, useLayoutEffect, useRef } from "react";

import { api } from "../../api/client";

/** Opens a proxied attachment link through the session-carrying client when plain navigation can't. */
export function openAuthedLink(event: MouseEvent<HTMLElement>): boolean {
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-authed]");
  const path = link?.getAttribute("href");
  if (!link || !path || !api.needsBlobUrl()) return false;
  event.preventDefault();
  void api.blobUrl(path).then(
    (url) => window.open(url, "_blank", "noopener"),
    () => undefined,
  );
  return true;
}

/** Sanitized message HTML; proxied images (`data-src`) load through the client's `blobUrl`. */
export function RenderedHtml({ html, onClick }: { html: string; onClick?: (event: MouseEvent<HTMLDivElement>) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !html.includes("data-src")) return;
    let live = true;
    for (const img of root.querySelectorAll<HTMLImageElement>("img[data-src]")) {
      const path = img.dataset.src;
      if (!path) continue;
      void api.blobUrl(path).then(
        (url) => {
          if (live) img.src = url;
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [html]);
  return (
    <div
      ref={ref}
      className="chat-msg-body rendered"
      onClick={(event) => {
        if (!openAuthedLink(event)) onClick?.(event);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
