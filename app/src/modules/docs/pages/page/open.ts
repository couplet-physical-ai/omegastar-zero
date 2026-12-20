// Opening a page.
// Everything a page needs starts side by side, the moment a click or the address names it.
// That is the page read, the static renderer, the editor with its Tiptap chunk, the live layer and the socket.
// The socket starts from what the cache knows of the page and the person, else beside the page read.
// A hover warms the same read and code. It never opens a socket and never counts a visit.
//
// User Timing for page-open QA, read with performance.getEntriesByName or getEntriesByType:
// - mark docs:open:<id> is the click or route change that opened the page. A cold load has none and starts at 0.
// - mark docs:static:<id> is the cached content on screen (DocBody).
// - mark docs:live:<id> is the body following the room (DocBody).
// - mark docs:editable:<id> is the live editor on screen and taking typing (DocBody).
// - measure docs:open-to-editable runs from the open to the body taking input, once per open.
//   Its detail is { page, editable }: editable is false for readers, whose live body is the end.

import { paths } from "../../data/client";
import { loadPage, PAGE_MAX_AGE } from "../../data/hooks";
import type { AcquireOptions, LiveDoc } from "../../data/liveDoc";
import { cache, docs, docsTransport, syncOwner } from "../../data/store";
import { atLeast, type Me, type Page } from "../../data/types";
import { asConnectError } from "../../host/connect";
import { refOfPath } from "../../host/deepLink";
import { loadStatic, preloadEditor, saveData } from "../../shell/editorApi";
import { loadLiveLayer, type LiveLayer } from "./liveLayer";

export const ANONYMOUS = "anonymous";

const noop = () => {};

/** 4409: the level is read again (the page refetches for everyone watching it); "read-only now"? */
async function rereadLevel(pageId: string): Promise<boolean> {
  const p = await docs().pageAs(pageId, "none");
  cache.invalidate(paths.page(pageId));
  return !atLeast(p.my_level, "edit");
}

const REFUSED: Record<number, number> = { 401: 4401, 403: 4403, 404: 4404 };

/** A socket that never opened: the page's meta says whether that was a refusal (401/403/404) or the network. */
async function refusalOf(pageId: string): Promise<number | null> {
  try {
    await docs().pageAs(pageId, "none");
    return null;
  } catch (e) {
    return REFUSED[asConnectError(e).status] ?? null;
  }
}

/** How a page's live doc is taken. An open and DocBody take it the same way, so DocBody keeps the open's socket. */
export function liveOptions(page: Page, owner: string): AcquireOptions {
  return {
    connect: docsTransport().socket,
    readOnly: !atLeast(page.my_level, "edit"),
    owner,
    onLevelChanged: () => rereadLevel(page.id),
    probe: () => refusalOf(page.id),
    noLocal: owner === ANONYMOUS,
    epoch: page.doc_epoch ?? null,
  };
}

interface Opening {
  id: string;
  /** When it opened (performance.now()). 0 is a cold load. Null is unknown, so it is not measured. */
  at: number | null;
  stop: AbortController;
  /** The open's own hold on the page's live doc, kept until DocBody holds it too. */
  hold: LiveDoc | null;
  /** DocBody holds the live doc: the open takes none. */
  taken: boolean;
  measured: boolean;
}

let opening: Opening | null = null;
/** Pages a mounted DocBody shows, with how many bodies show each. */
const bodies = new Map<string, number>();
/** When each page was last warmed: one hover read per page every PAGE_MAX_AGE while the cache keeps its answer. */
const warmedAt = new Map<string, number>();

const UUID = /^[0-9a-f-]{36}$/i;

/** The page the window's address names, or null. */
export function pageOfAddress(): string | null {
  if (typeof location === "undefined") return null;
  const ref = refOfPath(location.pathname, location.search, location.hash);
  const pg = ref?.kind === "docs.page" ? ref.params?.pg : undefined;
  return pg && UUID.test(pg) ? pg.toLowerCase() : null;
}

/** The page being opened, if any (tests and QA). */
export const openingPage = (): string | null => opening?.id ?? null;

/** Opens `id` (null: no page is open). `at` is when, from performance.now(). Opening the open page again does nothing. */
export function openPage(id: string | null, at: number | null) {
  if (opening?.id === id) return;
  const was = opening;
  opening = null;
  was?.stop.abort();
  was?.hold?.release();
  if (!id) return;
  const o: Opening = { id, at, stop: new AbortController(), hold: null, taken: bodies.has(id), measured: false };
  opening = o;
  if (!o.taken) for (const m of ["open", "static", "live", "editable"]) clearMark(`docs:${m}:${id}`);
  if (at) markAt(`docs:open:${id}`, at);
  readForOpen(o);
  void loadStatic().catch(noop);
  const level = cache.peek<Page>(paths.page(id))?.my_level;
  // Viewers never load the editor. An unknown level loads it unless the person asked for less data.
  if (level ? atLeast(level, "comment") : !saveData()) preloadEditor();
  void startRoom(o, loadLiveLayer());
}

const onMove = () => openPage(pageOfAddress(), now());

/** Follows every move between views (pushState with popstate, the back button): the page the address names opens. */
export function followAddress(): () => void {
  addEventListener("popstate", onMove);
  return () => removeEventListener("popstate", onMove);
}

/** When the first open of a window started: 0 when the window loaded at this address, else unknown. */
export function loadedAt(): number | null {
  const nav = typeof performance === "undefined" ? undefined : performance.getEntriesByType?.("navigation")[0];
  if (!nav || typeof location === "undefined") return null;
  try {
    return new URL(nav.name).pathname === location.pathname ? 0 : null;
  } catch {
    return null;
  }
}

/** The page read for an open, which counts the visit. A read in flight (a hover's) is waited for first: a hover's
 *  answer counts as old, so the open still reads the page once. */
function readForOpen(o: Opening) {
  const key = paths.page(o.id);
  if (!cache.entry(key)?.data && syncOwner()) void cache.hydrate(key).catch(noop);
  const read = () => {
    if (opening !== o) return;
    const flying = cache.entry(key)?.inflight;
    if (flying) void flying.then(read, read);
    else if (cache.due(key, PAGE_MAX_AGE)) void loadPage(o.id).catch(noop);
  };
  read();
}

/** Resolves with the cached answer for `key` once there is one, or with undefined when `stop` aborts. */
function dataOf<T>(key: string, stop: AbortSignal): Promise<T | undefined> {
  const have = cache.peek<T>(key);
  if (have !== undefined || stop.aborted) return Promise.resolve(have);
  return new Promise((resolve) => {
    const done = (v: T | undefined) => (off(), stop.removeEventListener("abort", end), resolve(v));
    const off = cache.subscribe(key, () => {
      const d = cache.peek<T>(key);
      if (d !== undefined) done(d);
    });
    const end = () => done(undefined);
    stop.addEventListener("abort", end, { once: true });
  });
}

/** The room's socket, as soon as the live layer is in and the cache knows the page and the person. */
async function startRoom(o: Opening, loading: Promise<LiveLayer>) {
  try {
    const [layer, page, me] = await Promise.all([loading, dataOf<Page>(paths.page(o.id), o.stop.signal), dataOf<Me>(paths.me(), o.stop.signal)]);
    const owner = me?.person?.id;
    if (opening !== o || o.taken || !page || page.deleted_at || !owner) return;
    o.hold = layer.acquireLiveDoc(o.id, liveOptions(page, owner));
  } catch {
    // DocBody loads the live layer again.
  }
}

/** DocBody shows `id` and holds its live doc: the open's own hold goes. The return value is for its unmount. */
export function bodyHolds(id: string): () => void {
  bodies.set(id, (bodies.get(id) ?? 0) + 1);
  const o = opening;
  if (o?.id === id) {
    o.taken = true;
    o.hold?.release();
    o.hold = null;
  }
  return () => {
    const n = (bodies.get(id) ?? 1) - 1;
    if (n > 0) bodies.set(id, n);
    else bodies.delete(id);
  };
}

/** The body takes input (DocBody): the marks, and the open's measure once. */
export function bodyReady(id: string, editable: boolean) {
  markOnce(`docs:live:${id}`);
  if (editable) markOnce(`docs:editable:${id}`);
  const o = opening;
  if (!o || o.id !== id || o.measured || o.at === null) return;
  o.measured = true;
  try {
    performance.measure("docs:open-to-editable", { start: o.at, end: now(), detail: { page: id, editable } });
  } catch {
    // No User Timing here.
  }
}

/** The live editor still waits, hidden, under the static copy (DocEditor's pending layer). */
const pending = () => !!document.querySelector(".os-doc-pending");

/** Runs `fn` once the live editor is on screen, at once when it is. The return value stops the wait. */
export function whenShown(fn: () => void): () => void {
  if (!pending()) {
    fn();
    return noop;
  }
  const watch = new MutationObserver(() => {
    if (pending()) return;
    watch.disconnect();
    fn();
  });
  watch.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  return () => watch.disconnect();
}

/** Hover or focus on a page link: its read (no visit, and it counts as old, so the open still reads and counts it)
 *  and the code a page needs. Never a socket. */
export function warmPage(id: string) {
  const key = paths.page(id);
  const last = warmedAt.get(id);
  const recent = last !== undefined && Date.now() - last <= PAGE_MAX_AGE && !!cache.entry(key);
  if (!recent && cache.due(key, PAGE_MAX_AGE)) {
    warmedAt.set(id, Date.now());
    void cache.fetch(key, () => docs().page(id, { visit: false }), { persist: true, fresh: false }).catch(noop);
  }
  void loadStatic().catch(noop);
  // Speculative code only when the person did not ask for less data.
  if (saveData()) return;
  void import("./DocsPage").catch(noop);
  void loadLiveLayer().catch(noop);
  const level = cache.peek<Page>(key)?.my_level;
  if (!level || atLeast(level, "comment")) preloadEditor();
}

/** Tests: forget every open, hold and warm-up. */
export function resetOpens() {
  openPage(null, null);
  bodies.clear();
  warmedAt.clear();
}

const now = () => (typeof performance === "undefined" ? 0 : performance.now());

/** Marks `name` unless this open marked it already. */
export function markOnce(name: string) {
  if (typeof performance !== "undefined" && !performance.getEntriesByName(name).length) performance.mark(name);
}

function markAt(name: string, at: number) {
  try {
    performance.mark(name, { startTime: at });
  } catch {
    // No User Timing here.
  }
}

function clearMark(name: string) {
  if (typeof performance !== "undefined") performance.clearMarks?.(name);
}
