// Docs addresses in this app, and links to them pasted from elsewhere.
// App routes: /docs, /docs/spaces/{key}, /docs/pages/{id} (#b-… or #h-…), /docs/pages/{id}/history,
// /docs/search, /docs/trash, /docs/templates, and /docs/d/{id}. The older forms /app/docs/{key}/{id} and /d/{id}
// are read too.

import type { PageRef } from "./omega";
import { isOwnHost, ownOrigin } from "./site";

export type DeepLink = { kind: "page"; page: PageRef };

const enc = encodeURIComponent;
const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const clean = (params: Record<string, string | null | undefined>) =>
  Object.fromEntries(Object.entries(params).filter(([, v]) => typeof v === "string" && v !== "")) as Record<string, string>;

/** A view ref; no `params` key when it has none (refs compare equal however they were made). */
const view = (kind: string, params: Record<string, string | null | undefined> = {}): PageRef => {
  const p = clean(params);
  return Object.keys(p).length ? { kind, params: p } : { kind };
};

/** The app path of a Docs view. */
export function docsPathOf(ref: PageRef): string {
  const p = ref.params ?? {};
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const q = (o: Record<string, string | undefined>) => {
    const s = new URLSearchParams(clean(o)).toString();
    return s ? `?${s}` : "";
  };
  switch (ref.kind) {
    case "docs.page":
      return p.pg ? `/docs/pages/${enc(p.pg)}${p.h === "1" ? "/history" : ""}${q({ ds: p.ds && p.ds !== "_" ? p.ds : undefined, t: p.t, v: p.v })}${p.a ? `#${enc(p.a)}` : ""}` : "/docs";
    case "docs.space":
      return p.ds ? `/docs/spaces/${enc(p.ds)}` : "/docs";
    case "docs.search":
      return `/docs/search${q({ q: p.q, ds: p.ds })}`;
    case "docs.trash":
      return `/docs/trash${q({ ds: p.ds })}`;
    case "docs.templates":
      return `/docs/templates${q({ ds: p.ds })}`;
    default:
      return "/docs";
  }
}

/** The Docs view an app path names, or null. A page address without its space has space "_" (any). */
export function refOfPath(pathname: string, search = "", hash = ""): PageRef | null {
  const sp = new URLSearchParams(search);
  const a = ANCHOR_RE.test(hash.replace(/^#/, "")) ? hash.replace(/^#/, "") : null;
  const parts = pathname.replace(/\/+$/, "").split("/").filter(Boolean).map(dec);
  if (parts.some((x) => x === ".." || x === ".")) return null;
  if (parts[0] === "app") parts.shift();
  const [root, a1, a2, a3] = parts;
  const page = (pg: string, ds?: string | null, more: Record<string, string | null> = {}) => view("docs.page", { ds: ds || "_", pg, t: sp.get("t"), v: sp.get("v"), a, ...more });
  if (root === "d" && a1 && !a2) return page(a1);
  if (root !== "docs") return null;
  if (!a1) return view("docs.home");
  if (a1 === "pages" && a2 && (!a3 || a3 === "history") && parts.length <= 4) return page(a2, sp.get("ds"), { h: a3 === "history" ? "1" : null });
  if (a1 === "d" && a2 && !a3) return page(a2);
  if (a1 === "spaces" && a2 && !a3) return view("docs.space", { ds: a2 });
  if (a1 === "search" && parts.length <= 3) return view("docs.search", { q: sp.get("q") ?? a2, ds: sp.get("ds") });
  if (a1 === "trash" && !a2) return view("docs.trash", { ds: sp.get("ds") });
  if (a1 === "templates" && !a2) return view("docs.templates", { ds: sp.get("ds") });
  if (a2 && !a3) return page(a2, a1);
  if (!a2) return view("docs.space", { ds: a1 });
  return null;
}

const ANCHOR_RE = /^[hb]-[A-Za-z0-9_-]{1,64}$/;

export function parseWebPath(pathname: string, search: string, _base: string, hash = ""): DeepLink | null {
  const page = refOfPath(pathname, search, hash);
  return page ? { kind: "page", page } : null;
}

/** An absolute link to one of our Docs views (this origin, or the omz:// and omegastar:// schemes), or null. */
export function parseDeepLink(href: string, server?: string): DeepLink | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  const ours = (o: string) => (typeof location !== "undefined" && o === location.origin) || (!!server && o === originOf(server)) || (/^https?:$/.test(u.protocol) && isOwnHost(u.hostname) && o === ownOrigin());
  const l =
    u.protocol === "omz:" || u.protocol === "omegastar:"
      ? parseWebPath(`/${u.host}${u.pathname}`, u.search, "/", u.hash)
      : /^https?:$/.test(u.protocol) && ours(u.origin)
        ? parseWebPath(u.pathname, u.search, "/", u.hash)
        : null;
  // A bare Docs link from outside opens your personal space once Docs knows it.
  const mine = personalDocs();
  if (l && l.page.kind === "docs.home" && mine) return { kind: "page", page: view("docs.space", { ds: mine }) };
  return l;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

export const webLink = (l: DeepLink, server: string) => `${server.replace(/\/+$/, "")}${docsPathOf(l.page)}`;
export const appLink = (l: DeepLink) => docsPathOf(l.page);
export const docsLinkPath = (ref: PageRef): string | null => docsPathOf(ref).replace(/^\//, "");
export const entityPage = (_l: DeepLink): PageRef | null => null;

/** Opens a link the view itself does not handle. */
export function stashLink(l: DeepLink) {
  history.pushState(null, "", docsPathOf(l.page));
  dispatchEvent(new PopStateEvent("popstate"));
}

let personal: (() => string | null) | null = null;
export const setPersonalDocs = (f: () => string | null) => void (personal = f);
export const personalDocs = () => personal?.() ?? null;
