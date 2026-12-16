// The services the editor gets for one page (editorApi.ts DocServices): uploads to the page, unfurls, page and
// people search, page links, file addresses. Everything goes through Docs' data layer; nothing here is editor code.

import { attachmentUrl, pageFileUrl } from "../../data/client";
import { docs, events } from "../../data/store";
import { asConnectError } from "../../host/connect";
import type { DocsEvent } from "../../data/types";
import { askedById, personId } from "../../data/people";
import { imageSrc, seedSigned, subscribeSigned } from "../../data/images";
import { docsWebLink } from "../../shell/links";
import type { DocServices, FileRef, PersonHit } from "../../shell/editorApi";
import type { PageRef } from "../../host/omega";
import { shareServer } from "../../host/shell";
import { webLink } from "../../host/deepLink";
import { followLink, routeHref, type Here } from "./linkRoute";

export interface PageOpeners {
  openPage(id: string, anchor?: string, opts?: { newTab?: boolean }): void;
  openLink(url: string): void;
  requestAccess?(pageId: string): void;
  openEntity?(kind: string, id: string): void;
}

const MAX_UPLOAD = 64 << 20;

/** The editor's person card asks by id: that one person (name, email; the photo from /principals when it has one),
 *  never a stored address; [] when no one has that id. */
async function personById(id: string): Promise<PersonHit[]> {
  const p = await docs().person(id).catch(() => null);
  if (!p || p.id.toLowerCase() !== id) return [];
  const row = await docs().principals(p.email, "person").then((r) => r.items.find((x) => personId(x) === id), () => undefined);
  return [{ id, email: p.email, name: p.name || p.email, avatar: row?.avatar_url ?? undefined, ...(p.active ? {} : { active: false }) }];
}

/** A link in a page: app routes open in Omega Star, fragments scroll this page, the rest open outside it. */
export function linkOpener(open: (page: PageRef) => void, here?: Here): (url: string) => void {
  return (url) => followLink(url, { server: shareServer(), here, open });
}

/** What the server may preview: a website, or one of our app routes; never another path on our own server. */
function previewable(url: string): string | null {
  const server = shareServer();
  const r = routeHref(url, server);
  if (r.kind === "app") return url.startsWith("/") ? webLink(r.link, server) : url;
  return r.kind === "outside" && !r.own && /^https?:/i.test(r.url) ? r.url : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Pages this window heard trashed or deleted (and not restored since): a 404 for them is "not found". */
const gone = new Set<string>();
let watchingGone = false;
function watchGone() {
  if (watchingGone) return;
  watchingGone = true;
  events.on((e) => {
    if (!e.page_id || (e.type !== "page" && e.type !== "tree")) return;
    if (e.op === "trashed" || e.op === "deleted") gone.add(e.page_id);
    if (e.op === "restored") gone.delete(e.page_id);
  });
}

/** How a page read failed, as the editor's views say it: null = gone (we saw it go, or the link is no page id),
 *  noAccess = 404/403 (the server's word for "not viewable"; anyone may still ask, API.md §5), else a load failure. */
function readFailed(id: string, e: unknown): null | { noAccess: true } {
  const status = asConnectError(e).status;
  if (status === 404 && (gone.has(id) || !UUID.test(id))) return null;
  if (status === 404 || status === 403) return { noAccess: true };
  if (status === 400 && !UUID.test(id)) return null;
  throw e;
}

/** Whether an event changes what a link, include or child list shows of `id` (title, content, access, place). */
function touches(e: DocsEvent, id: string): boolean {
  if (e.type === "resync") return true;
  if (e.page_id !== id) return false;
  if (e.type === "page") return e.op !== "version";
  return e.type === "tree" || e.type === "access";
}

/** Content events come with every store of a busy page: each subscriber refetches at most once per THROTTLE_MS. */
export const THROTTLE_MS = 2_000;

/** `subscribePage`: the event stream stays open while a view listens. */
export function subscribePage(id: string, fn: () => void): () => void {
  watchGone();
  const release = events.use();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = 0;
  const fire = () => ((timer = null), (last = Date.now()), fn());
  const off = events.on((e) => {
    if (!touches(e, id) || timer) return;
    const wait = THROTTLE_MS - (Date.now() - last);
    if (wait <= 0) fire();
    else timer = setTimeout(fire, wait);
  });
  return () => {
    off();
    release();
    if (timer) clearTimeout(timer);
  };
}

/** `subscribeFiles`: the editor re-reads fileUrl when new signatures land (optional until its build has it). */
export type PageServices = DocServices & { subscribeFiles(fn: () => void): () => void };

/** `images` from GET /pages/{id}: external image srcs already signed for this page. */
export function makeServices(pageId: string, spaceKey: string, o: PageOpeners, images: Record<string, string> = {}): PageServices {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const api = () => docs();
  seedSigned(images);
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const own = (x: string | null | undefined) => (x ? (imageSrc(x) ?? undefined) : undefined);
  return {
    async upload(file, onProgress) {
      if (file.size > MAX_UPLOAD) throw new Error(`${file.name} is larger than 64 MB`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      onProgress?.(0.05);
      const a = await api().upload(pageId, bytes, { name: file.name, type: file.type });
      onProgress?.(1);
      return { attachmentId: a.id, blobId: a.blob_id, url: a.url || attachmentUrl(a.id), name: a.filename, size: a.size, mime: a.mime, width: a.width ?? null, height: a.height ?? null };
    },
    async unfurl(url) {
      const target = previewable(url);
      const p = target ? await api().unfurl(target).catch(() => null) : null;
      if (!p || p.restricted) return null;
      return {
        title: p.title ?? undefined, description: p.summary ?? p.subtitle ?? undefined, image: own(p.image), site: p.site_name ?? p.provider_label,
        favicon: own(p.favicon_url), imageWidth: p.image_width ?? undefined, imageHeight: p.image_height ?? undefined, url: p.canonical_url,
      };
    },
    async searchPages(q) {
      const r = await api().quick(q, undefined, 10);
      return r.items.map((h) => ({ id: h.id, title: h.title || "Untitled", space: h.space_name || h.space_key, icon: h.icon }));
    },
    async searchPeople(q) {
      const byId = askedById(q);
      if (byId) return personById(byId);
      const r = await api().principals(q, "person");
      // The editor writes `id` into the mention: the bare person id the server resolves (never `person:<uuid>`).
      return r.items.filter((p) => p.kind === "person" && personId(p)).map((p) => ({ id: personId(p)!, email: p.value ?? p.sublabel ?? "", name: p.label, avatar: p.avatar_url ?? undefined }));
    },
    async resolvePage(id) {
      watchGone();
      try {
        const p = await api().pageAs(id, "none");
        return { title: p.title || "Untitled", space: p.space.name, icon: p.icon };
      } catch (e) {
        return readFailed(id, e);
      }
    },
    openPage: o.openPage,
    openLink: o.openLink,
    linkToBlock: (blockId) => docsWebLink(spaceKey, pageId, `b-${blockId}`),
    // Same-origin or null, never a third-party URL: external srcs go through the signed proxy.
    fileUrl(ref: FileRef, opts) {
      if (ref.attachmentId) return attachmentUrl(ref.attachmentId, opts?.download);
      if (ref.blobId) return pageFileUrl(pageId, ref.blobId);
      return ref.src ? imageSrc(ref.src) : null;
    },
    subscribeFiles: subscribeSigned,
    requestAccess: o.requestAccess,
    async getPage(id: string, blockId?: string) {
      watchGone();
      try {
        const p = await api().pageAs(id, "json", blockId);
        return { title: p.title, doc: p.content };
      } catch (e) {
        return readFailed(id, e);
      }
    },
    subscribePage,
    async childPages(id, depth) {
      const r = await api().descendants(id, depth);
      return r.items;
    },
    async searchEntities(q) {
      const r = await api().entities(q).catch(() => ({ items: [] }));
      return r.items.map((e) => ({ kind: e.kind, id: e.id, title: e.title, subtitle: e.code ?? undefined }));
    },
    async resolveEntity(kind, id) {
      const r = await api().resolveEntity(id).catch(() => null);
      const e = r?.outcome === "exact" ? r.entity : null;
      return e && e.kind === kind ? { title: e.title, subtitle: e.code ?? undefined } : null;
    },
    openEntity: o.openEntity,
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
