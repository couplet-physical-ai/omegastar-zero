// Where a link written in a page goes. Ours (an app route: /d/…, /app/…, /e/…, our https or omegastar:// links) opens
// in Omega Star; a fragment scrolls this page; anything else, same-origin paths included, is treated as external.

import type { PageRef } from "../../host/omega";
import { entityPage, parseDeepLink, parseWebPath, stashLink, type DeepLink } from "../../host/deepLink";
import { openOutside } from "../../host/shell";
import { ANCHOR, docsRef } from "../../shell/nav";
import { linkAllowed } from "../../schema/url";

export type LinkRoute =
  | { kind: "app"; link: DeepLink }
  | { kind: "here"; anchor: string }
  /** `own`: a path on our own server that is not an app route (/api, /auth, files): never fetched by the app. */
  | { kind: "outside"; url: string; own: boolean }
  | { kind: "none" };

const PROBE = "https://omegastar.invalid";
const NONE: LinkRoute = { kind: "none" };

const originOf = (u: string): string | null => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

/** `server`: our server's origin (links resolve against it; on web it is this page's origin). */
export function routeHref(href: string, server: string): LinkRoute {
  // The editor's one link rule first: what it refuses (controls, spaces, backslash, other schemes) goes nowhere.
  if (!linkAllowed(href)) return NONE;
  if (href.startsWith("#")) return ANCHOR.test(href.slice(1)) ? { kind: "here", anchor: href.slice(1) } : NONE;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return absolute(href, server);
  if (!href.startsWith("/") || href.startsWith("//")) return NONE;
  let u: URL;
  try {
    u = new URL(href, PROBE);
  } catch {
    return NONE;
  }
  if (u.origin !== PROBE) return NONE;
  const link = parseWebPath(u.pathname, u.search, "/app/", u.hash);
  if (link) return { kind: "app", link };
  return { kind: "outside", url: `${server.replace(/\/+$/, "")}${u.pathname}${u.search}${u.hash}`, own: true };
}

function absolute(href: string, server: string): LinkRoute {
  const link = parseDeepLink(href);
  if (link) return { kind: "app", link };
  if (/^(mailto|tel):/i.test(href)) return { kind: "outside", url: href, own: false };
  if (!/^https?:\/\//i.test(href)) return NONE;
  const o = originOf(href);
  const own = !!o && (o === originOf(server) || (typeof location !== "undefined" && o === location.origin));
  return { kind: "outside", url: href, own };
}

/** The Docs or record page a link opens in this view's own opener, or null (canvases go to the shell). */
function pageOf(l: DeepLink): PageRef | null {
  if (l.kind === "page") return l.page;
  if (l.kind === "entity") return entityPage(l);
  return null;
}

export interface Here {
  space: string;
  pageId: string;
  /** A link to this same page (its address may not change): show its thread / anchor here. */
  again?(params: Record<string, string>): void;
}

/** Follow a link from a page: never navigates this window to a non-app path, never fetches one. */
export function followLink(href: string, o: { server: string; here?: Here; open(page: PageRef): void }): void {
  const r = routeHref(href, o.server);
  if (r.kind === "here") return void (o.here && o.open(docsRef.page(o.here.space, o.here.pageId, r.anchor)), o.here?.again?.({ a: r.anchor }));
  if (r.kind === "app") {
    const page = pageOf(r.link);
    if (page?.kind === "docs.page" && page.params?.pg === o.here?.pageId) o.here?.again?.(page.params ?? {});
    if (page) return o.open(page);
    // A canvas opens as its own Omega Star tab through the shell, as a clicked link anywhere in the app does.
    return stashLink(r.link);
  }
  if (r.kind !== "outside") return;
  if (/^https?:/i.test(r.url)) return openOutside(r.url);
  void window.open(r.url, "_blank", "noopener,noreferrer");
}

/** Plain clicks on links in a document body go through `openLink` (the browser would follow /auth/… in this
 * window); a modified or middle click on a non-app link is sent outside too. Runs after the app's own handlers. */
export function onDocLinkClick(server: string, openLink: (url: string) => void) {
  return (e: MouseEvent) => {
    if (e.defaultPrevented || e.button > 1 || (e.type === "click" && e.button !== 0)) return;
    const a = (e.target as Element | null)?.closest?.("a[href]");
    if (!a?.closest(".os-doc-body")) return;
    const href = a.getAttribute("href") ?? "";
    const modified = e.type === "auxclick" || e.metaKey || e.ctrlKey || e.shiftKey;
    const r = routeHref(href, server);
    if (modified && r.kind === "app") return;
    e.preventDefault();
    if (r.kind !== "none") openLink(href);
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
