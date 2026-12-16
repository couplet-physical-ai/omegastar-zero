// One typed function per /api/v1/docs route (API.md). Read paths double as cache keys (./cache.ts), so a read and
// the writes that change it name the same key.

import type { DocsTransport } from "./transport";
import { asConnectError, ConnectError, type Method } from "../host/connect";
import type * as T from "./types";

const enc = encodeURIComponent;

/** "?a=1&b=2" from the defined, non-empty values (sorted, so equal queries make equal cache keys). */
export function qs(q: Record<string, string | number | boolean | null | undefined>): string {
  const pairs = Object.entries(q)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${enc(k)}=${enc(String(v))}`);
  return pairs.length ? `?${pairs.join("&")}` : "";
}

/** The read paths, which are also the cache keys. */
export const paths = {
  me: () => "/me",
  spaces: () => "/spaces",
  space: (key: string) => `/spaces/${enc(key)}`,
  tree: (key: string) => `/spaces/${enc(key)}/tree`,
  spaceAccess: (key: string) => `/spaces/${enc(key)}/access`,
  page: (id: string) => `/pages/${enc(id)}`,
  ancestors: (id: string) => `/pages/${enc(id)}/ancestors`,
  children: (id: string) => `/pages/${enc(id)}/children`,
  descendants: (id: string, depth: number) => `/pages/${enc(id)}/descendants${qs({ depth })}`,
  backlinks: (id: string) => `/pages/${enc(id)}/backlinks`,
  pageAccess: (id: string) => `/pages/${enc(id)}/access`,
  versions: (id: string) => `/pages/${enc(id)}/versions`,
  version: (id: string, n: number) => `/pages/${enc(id)}/versions/${n}`,
  diff: (id: string, n: number, against: number | "head") => `/pages/${enc(id)}/versions/${n}/diff${qs({ against })}`,
  comments: (id: string) => `/pages/${enc(id)}/comments`,
  attachments: (id: string) => `/pages/${enc(id)}/attachments`,
  accessRequests: (status: "pending" | "all" = "pending") => `/access-requests?status=${status}`,
  recent: (o: { space?: string; edited?: boolean } = {}) => `/recent${qs(o)}`,
  starred: () => "/starred",
  trash: (space?: string) => `/trash${qs({ space })}`,
  templates: (space?: string) => `/templates${qs({ space })}`,
  template: (id: string) => `/templates/${enc(id)}`,
  search: (q: T.SearchQuery) => `/search${qs({ ...q })}`,
  quick: (q: string, space?: string, limit?: number) => `/quick${qs({ q, space, limit })}`,
  principals: (q: string, kinds?: string) => `/principals${qs({ q, kinds })}`,
  /** The platform's identity route (outside /docs): any signed-in caller may read any person, active or not. */
  personById: (id: string) => `__root__/api/v1/people/${enc(id)}`,
  notifications: (unread?: boolean) => `/notifications${qs({ unread: unread ? "true" : undefined })}`,
  labels: (q?: string, cursor?: string) => `/labels${qs({ q, cursor })}`,
  labelPages: (name: string) => `/labels/${enc(name)}/pages`,
  unfurl: (url: string) => `/unfurl${qs({ url })}`,
  resolve: (url: string) => `/resolve${qs({ url })}`,
};

/** The browser-facing URL of an attachment or a page's blob (API.md §10 fileUrl mapping). */
export const attachmentUrl = (id: string, download = false) => `/api/v1/docs/attachments/${enc(id)}/content${download ? "?download=true" : ""}`;
export const pageFileUrl = (page: string, blob: string) => `/api/v1/docs/pages/${enc(page)}/files/${enc(blob)}`;

export type DocsApi = ReturnType<typeof docsApi>;

/** POST /templates: from Markdown/content, or from a page (`from_page_id`: edit there, admin of the target). */
export interface NewTemplate {
  space_key?: string | null;
  name: string;
  description?: string;
  icon?: string;
  category?: string;
  content?: unknown;
  markdown?: string;
  from_page_id?: string;
  /** A source-page admin's yes to a template more people can read (else 409 docs_template_widens). */
  widen?: boolean;
}

/** 503 `docs_*_busy` (+ Retry-After: 1): nothing was done, the server asks to try again. */
const isBusy = (e: unknown) => {
  const x = e as { status?: number; code?: string } | null;
  return x?.status === 503 && typeof x.code === "string" && /^docs_[a-z_]+_busy$/.test(x.code);
};

/** How long to wait before the one silent retry (API.md §1 `error.retry_after_s`, 13:07Z; 1 s when an older server
 *  leaves it out): busy 503s (`docs_*_busy`, `docs_import_settling`) and 429 `docs_rate_limited`. Floor 250 ms; a wait
 *  past 30 s isn't waited out silently (the caller shows it); anything else isn't retried (null). */
function retryIn(e: unknown, read: boolean, content = false): number | null {
  const x = e as { status?: number; code?: string; body?: { retry_after_s?: unknown; error?: { retry_after_s?: unknown } } } | null;
  // 503 db_busy may have written part of a write: a read goes again by itself, and a content write, which the server
  // refuses with nothing applied (API.md §15, 18:3xZ); a read of stored state not yet flushed (room_store_slow) too.
  const dbBusy = (read || content) && x?.status === 503 && x.code === "db_busy";
  const unflushed = read && x?.status === 503 && x.code === "room_store_slow";
  // Any 429 (docs_rate_limited, the platform's keyed-write share, …) was not processed: it goes again, read or write.
  const retryable = dbBusy || unflushed || isBusy(e) || (x?.status === 503 && x.code === "docs_import_settling") || x?.status === 429;
  if (!retryable) return null;
  const said = x?.body?.error?.retry_after_s ?? x?.body?.retry_after_s;
  if (typeof said !== "number" || !Number.isFinite(said)) return BUSY_RETRY_MS;
  return said > SILENT_MAX_S ? null : Math.max(RETRY_FLOOR_MS, said * 1000);
}
const SILENT_MAX_S = 30;
const RETRY_FLOOR_MS = 250;

/** One more try after a busy or rate-limited answer (API.md §15), silently; a second refusal is the caller's error. */
export function retryBusy<R>(f: () => Promise<R>, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), method: Method = "GET", path = ""): Promise<R> {
  return f().catch((e: unknown) => {
    const ms = retryIn(e, method === "GET", isContentWrite(method, path));
    return ms === null ? Promise.reject(e) : wait(ms).then(f);
  });
}
export const BUSY_RETRY_MS = 1_000;

/** A page's content writes: ops, the whole content, a version restore. Their 503 db_busy means nothing applied. */
const CONTENT_WRITE = /^\/pages\/[^/?]+\/(ops|content|versions\/\d+\/restore)$/;
const isContentWrite = (method: Method, path: string) => method !== "GET" && CONTENT_WRITE.test(path);

/** A write that failed this way may still have landed (db_busy, except on a content write; room_store_slow, which a
 *  Docs write never answers: unknown; any 5xx; a timeout). Busy codes that promise nothing was done are not among them. */
const mayHaveLanded = (e: unknown, method: Method, path: string) => {
  const x = asConnectError(e);
  if (x.code === "db_busy" && isContentWrite(method, path)) return false;
  return !isBusy(x) && x.code !== "docs_import_settling" && (x.status >= 500 || x.code === "timeout");
};
const CHECK_FIRST = "It may have gone through: the page now shows what was saved. Check it before you try again.";
/** 500 docs_write_unaudited: the write is stored, only its audit row isn't (API.md §15; the error shape alone, with
 *  no id or revision). Told once to the log: page id and the revision read back match the server's own line. */
type Back = { id?: string; page_id?: string; content_rev?: number | null; version?: number | null } | null | undefined;
function noteUnaudited(method: Method, path: string, got: Back, at = new Date()) {
  const page = got?.page_id ?? path.match(/^\/pages\/([^/?]+)/)?.[1] ?? (path === "/pages" ? got?.id : undefined);
  const rev = got?.content_rev ?? got?.version;
  const which = `${page ? `, page ${page}` : ""}${typeof rev === "number" ? `, read back at revision ${rev}` : ""}`;
  console.warn(`docs: ${method} ${path} was stored without its audit entry (docs_write_unaudited) at ${at.toISOString()}${which}`);
}

/** omega/connect.ts's hints for an answer without one of its own (not exported there: first-load bytes; data.test
 *  pins them): a read's, a write's. A Docs write that may have landed says what the re-read shows instead. */
export const SHARED_HINTS = ["Try again in a moment.", "It may have gone through. Check before you try again."];
const ownHint = (e: ConnectError) => !!e.hint.trim() && !SHARED_HINTS.includes(e.hint);

/** A content write's second db_busy: nothing was applied either time, so trying again is safe (its own words). */
function nothingDone(e: unknown, method: Method, path: string): unknown {
  const x = asConnectError(e);
  if (x.code !== "db_busy" || !isContentWrite(method, path)) return e;
  return new ConnectError({ ...x.toJSON(), code: "db_busy_nothing_done", hint: "", body: x.body, ms: x.ms });
}

/** `unsure(path)`: a write may have landed after all, so the app re-reads what it shows; its hint never says "safe to
 *  repeat" (the shared transport's default for any 5xx). */
export function docsApi(t: DocsTransport, hooks: { unsure?(path: string): void } = {}) {
  const ask = <R>(method: Method, path: string, body?: unknown) =>
    retryBusy(() => t.request<R>(method, path, body), undefined, method, path).catch((e: unknown) => {
      if (method === "GET") throw e;
      if (!mayHaveLanded(e, method, path)) throw nothingDone(e, method, path);
      hooks.unsure?.(path);
      const x = asConnectError(e);
      if (x.code === "docs_write_unaudited") return unaudited<R>(x, method, path, body);
      throw ownHint(x) ? x : new ConnectError({ ...x.toJSON(), hint: CHECK_FIRST, body: x.body, ms: x.ms });
    });
  /** Stored all the same: a success. A delete answers nothing anyway; a PATCH or PUT answers with its resource read
   *  again; a create with this client's id with the created item read back; anything else stays an error whose words
   *  say it was saved (and nothing is rolled back: cache.ts). */
  const unaudited = <R>(x: ConnectError, method: Method, path: string, body: unknown): Promise<R> => {
    const id = (body as { id?: unknown } | null)?.id;
    const back = method === "DELETE" ? null : method === "PATCH" || method === "PUT" ? get<R>(path) : typeof id === "string" ? readBack<R>(path, id) : null;
    const told = (got?: R) => (noteUnaudited(method, path, got as Back), got);
    if (method === "DELETE") return Promise.resolve(told() as R);
    if (!back) return (told(), Promise.reject(x));
    return back.then((r) => told(r) ?? Promise.reject(x), () => (told(), Promise.reject(x)));
  };
  /** A created item by the id this client gave it: a page, or a comment (thread roots and their replies). */
  const readBack = <R>(path: string, id: string): Promise<R | undefined> | null => {
    if (path === "/pages") return get<R>(paths.page(id));
    if (!/^\/pages\/[^/]+\/comments$/.test(path)) return null;
    return get<T.ListOut<T.Comment>>(path).then((l) => l.items.flatMap((c) => [c, ...(c.replies ?? [])]).find((c) => c.id === id) as R | undefined);
  };
  const get = <R>(path: string) => ask<R>("GET", path);
  const post = <R>(path: string, body?: unknown) => ask<R>("POST", path, body ?? {});
  const patch = <R>(path: string, body: unknown) => ask<R>("PATCH", path, body);
  const put = <R>(path: string, body: unknown) => ask<R>("PUT", path, body);
  const del = <R>(path: string) => ask<R>("DELETE", path);
  return {
    get,
    me: () => get<T.Me>(paths.me()),
    // spaces
    spaces: (o: { q?: string; kind?: string; starred?: boolean; include_archived?: boolean; limit?: number } = {}) => get<T.ListOut<T.DocSpace>>(`${paths.spaces()}${qs({ limit: 200, ...o })}`),
    space: (key: string) => get<T.DocSpace>(paths.space(key)),
    createSpace: (b: T.NewSpace) => post<T.DocSpace>(paths.spaces(), b),
    updateSpace: (key: string, b: T.SpacePatch) => patch<T.DocSpace>(paths.space(key), b),
    deleteSpace: (key: string) => del<{ id: string; deleted_at: string }>(`${paths.space(key)}${qs({ confirm: key })}`),
    tree: (key: string) => get<T.SpaceTree>(paths.tree(key)),
    spaceAccess: (key: string) => get<T.SpaceAccess>(paths.spaceAccess(key)),
    setSpaceAccess: (key: string, grants: T.GrantIn[], o: { force?: boolean; if_match?: string } = {}) => put<T.SpaceAccess>(paths.spaceAccess(key), { grants, ...o }),
    starSpace: (key: string, on: boolean) => (on ? put<{ starred: boolean }>(`${paths.space(key)}/star`, {}) : del<{ starred: boolean }>(`${paths.space(key)}/star`)),
    watchSpace: (key: string, on: boolean) => (on ? put<{ watching: boolean }>(`${paths.space(key)}/watch`, {}) : del<{ watching: boolean }>(`${paths.space(key)}/watch`)),
    // pages
    createPage: (b: T.NewPage) => post<T.Page>("/pages", b),
    page: (id: string, o: { visit?: boolean } = {}) => get<T.Page>(`${paths.page(id)}${qs({ visit: o.visit === false ? "false" : undefined })}`),
    pageAs: (id: string, format: T.ContentFormat, block?: string) => get<T.Page>(`${paths.page(id)}${qs({ format, block, visit: "false" })}`),
    updatePage: (id: string, b: T.PagePatch) => patch<T.Page>(paths.page(id), b),
    movePage: (id: string, b: T.MoveIn) => post<T.PageSummary>(`${paths.page(id)}/move`, b),
    /** Nothing written: whether that move would let more people see the page, and whether you may do it anyway. */
    moveWidens: (id: string, b: T.MoveIn) => post<T.MoveWidens>(`${paths.page(id)}/move`, { ...b, dry_run: true }),
    copyPage: (id: string, b: T.CopyIn) => post<T.PageSummary>(`${paths.page(id)}/copy`, b),
    /** Nothing written: whether that copy would be readable by more people than the page (missing: unknown). */
    copyWidens: (id: string, b: T.CopyIn) => post<{ widens?: boolean }>(`${paths.page(id)}/copy`, { ...b, dry_run: true }),
    trashPage: (id: string) => del<{ id: string; deleted_at: string; trashed: number }>(paths.page(id)),
    restorePage: (id: string) => post<T.PageSummary>(`${paths.page(id)}/restore`),
    deleteForever: (id: string) => del<unknown>(`${paths.page(id)}/forever`),
    // A whole-page write names the content_rev it read (409 docs_stale_rev: read again), or says overwrite.
    replaceContent: (id: string, b: { format?: "json" | "markdown" | "html"; content: unknown; version_label?: string } & ({ base_rev: number } | { overwrite: true })) =>
      put<{ content_rev: number | null; version: number | null; changed_blocks: number } & T.WriteStored>(`${paths.page(id)}/content`, b),
    children: (id: string) => get<T.ListOut<T.PageSummary>>(paths.children(id)),
    descendants: (id: string, depth = 1) => get<{ items: T.Descendant[]; truncated: boolean }>(paths.descendants(id, depth)),
    ancestors: (id: string) => get<{ items: T.PageRef[] }>(paths.ancestors(id)),
    backlinks: (id: string) => get<T.ListOut<T.PageSummary>>(paths.backlinks(id)),
    exportUrl: (id: string, format: "markdown" | "html" | "pdf-html", children = false) => `/api/v1/docs/pages/${enc(id)}/export${qs({ format, children: children ? "true" : undefined })}`,
    exportPage: (id: string, format: "markdown" | "html" | "pdf-html") => get<string>(`${paths.page(id)}/export${qs({ format })}`),
    // access
    pageAccess: (id: string) => get<T.PageAccess>(paths.pageAccess(id)),
    setPageAccess: (id: string, b: { restricted: boolean; grants?: T.GrantIn[]; force?: boolean; if_match?: string }) => put<T.PageAccess>(paths.pageAccess(id), b),
    requestAccess: (id: string, b: { level: "view" | "comment" | "edit"; message?: string }) => post<{ requested: boolean }>(`${paths.page(id)}/access-requests`, b),
    accessRequests: (status: "pending" | "all" = "pending") => get<T.ListOut<T.AccessRequest>>(paths.accessRequests(status)),
    /** `scope: "page"`: this page only, where the request's grant_scope would land on an ancestor or the space. */
    grantRequest: (rid: string, level?: T.Level, scope?: "page") => post<T.AccessRequest>(`/access-requests/${enc(rid)}/grant`, { ...(level ? { level } : {}), ...(scope ? { scope } : {}) }),
    denyRequest: (rid: string) => post<T.AccessRequest>(`/access-requests/${enc(rid)}/deny`),
    // stars, watching
    star: (id: string, on: boolean) => (on ? put<{ starred: boolean }>(`${paths.page(id)}/star`, {}) : del<{ starred: boolean }>(`${paths.page(id)}/star`)),
    watch: (id: string, on: boolean) => (on ? put<{ watching: boolean }>(`${paths.page(id)}/watch`, {}) : del<{ watching: boolean }>(`${paths.page(id)}/watch`)),
    // versions
    versions: (id: string) => get<T.ListOut<T.Version>>(paths.versions(id)),
    nameVersion: (id: string, label: string) => post<T.Version>(paths.versions(id), { label }),
    version: (id: string, n: number) => get<T.VersionFull>(paths.version(id, n)),
    diff: (id: string, n: number, against: number | "head" = "head") => get<T.VersionDiff>(paths.diff(id, n, against)),
    /** Stored state (API.md §9): answers once what was applied is stored, 503 room_store_slow when not within 10 s. */
    pageState: (id: string, sv?: string) => get<{ update: string }>(`${paths.page(id)}/state${qs({ sv })}`),
    restoreVersion: (id: string, n: number) => post<{ content_rev: number | null; version: number } & T.WriteStored>(`${paths.version(id, n)}/restore`),
    // comments, reactions
    comments: (id: string, o: { kind?: "page" | "inline"; resolved?: "true" | "false" | "all" } = {}) => get<T.ListOut<T.Comment>>(`${paths.comments(id)}${qs(o)}`),
    addComment: (id: string, b: T.NewComment) => post<T.Comment>(paths.comments(id), b),
    editComment: (cid: string, b: { body?: unknown; markdown?: string }) => patch<T.Comment>(`/comments/${enc(cid)}`, b),
    deleteComment: (cid: string) => del<unknown>(`/comments/${enc(cid)}`),
    resolveComment: (cid: string) => post<T.Comment>(`/comments/${enc(cid)}/resolve`),
    reopenComment: (cid: string) => post<T.Comment>(`/comments/${enc(cid)}/reopen`),
    react: (target_kind: "page" | "comment", target_id: string, emoji: string) => put<{ reactions: T.Reaction[] }>("/reactions", { target_kind, target_id, emoji }),
    unreact: (target_kind: "page" | "comment", target_id: string, emoji: string) => del<{ reactions: T.Reaction[] }>(`/reactions${qs({ target_kind, target_id, emoji })}`),
    // labels, attachments
    labels: (q?: string, cursor?: string) => get<T.ListOut<T.Label>>(paths.labels(q, cursor)),
    labelPages: (name: string) => get<T.ListOut<T.PageSummary>>(paths.labelPages(name)),
    setLabels: (id: string, labels: string[]) => put<{ labels: string[] }>(`${paths.page(id)}/labels`, { labels }),
    addLabel: (id: string, name: string) => post<{ labels: string[] }>(`${paths.page(id)}/labels`, { name }),
    removeLabel: (id: string, name: string) => del<{ labels: string[] }>(`${paths.page(id)}/labels/${enc(name)}`),
    attachments: (id: string) => get<T.ListOut<T.Attachment>>(paths.attachments(id)),
    upload: (page: string, bytes: Uint8Array, meta: { name: string; type: string }) => t.upload(page, bytes, meta),
    removeAttachment: (aid: string) => del<unknown>(`/attachments/${enc(aid)}`),
    // lists
    recent: (o: { space?: string; edited?: boolean } = {}) => get<T.ListOut<T.Visit>>(paths.recent(o)),
    starred: () => get<T.ListOut<T.StarredItem>>(paths.starred()),
    trash: (space?: string) => get<T.ListOut<T.TrashItem>>(paths.trash(space)),
    // templates
    templates: (space?: string) => get<T.ListOut<T.Template>>(paths.templates(space)),
    template: (tid: string) => get<T.Template>(paths.template(tid)),
    createTemplate: (b: NewTemplate) => post<T.Template & { widens?: boolean }>("/templates", b),
    /** Nothing written: whether a template from `from_page_id` would be readable by more people than the page. */
    templateWidens: (b: NewTemplate & { from_page_id: string }) => post<{ widens?: boolean }>("/templates", { ...b, dry_run: true }),
    updateTemplate: (tid: string, b: Partial<{ name: string; description: string; icon: string; category: string; content: unknown }>) => patch<T.Template>(paths.template(tid), b),
    deleteTemplate: (tid: string) => del<unknown>(paths.template(tid)),
    useTemplate: (tid: string, b: { space_key: string; parent_id?: string | null; after_id?: string; before_id?: string; title?: string }) => post<T.Page>(`${paths.template(tid)}/use`, b),
    // search, people
    search: (q: T.SearchQuery) => get<T.SearchResults>(paths.search(q)),
    quick: (q: string, space?: string, limit = 10) => get<{ items: T.QuickHit[] }>(paths.quick(q, space, limit)),
    principals: (q: string, kinds?: string) => get<{ items: T.Principal[] }>(paths.principals(q, kinds)),
    resolve: (url: string) => get<{ page: T.PageRef | null; restricted: boolean }>(paths.resolve(url)),
    // Omega Star records, for entity links (existing routes outside /docs)
    entities: (q: string) => t.request<{ items: { kind: string; id: string; code?: string | null; title: string; score?: number }[] }>("GET", `__root__/api/v1/search${qs({ q, limit: 10 })}`),
    /** One person by id (the platform's identity route): who a mention names, active or not. */
    person: (id: string) => t.request<T.PersonById>("GET", paths.personById(id)),
    resolveEntity: (id: string) => t.request<{ outcome: string; entity?: { kind: string; id: string; code?: string | null; title: string } }>("GET", `__root__/api/v1/resolve${qs({ q: id })}`),
    // notifications
    notifications: (unread?: boolean) => get<T.NotificationList>(paths.notifications(unread)),
    markRead: (ids: string[] | "all") => post<{ unread_count: number }>("/notifications/read", ids === "all" ? { all: true } : { ids }),
    // unfurl
    unfurl: (url: string) => get<T.LinkPreview | null>(paths.unfurl(url)),
    signImages: (urls: string[]) => post<{ urls: Record<string, string | null> }>("/unfurl/sign", { urls }),
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
