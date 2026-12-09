// The plugin ↔ host contract (`@omegastar-zero/sdk`, host version 1). The app publishes its host under
// `Symbol.for("omegastar-zero.host")` on `globalThis` before any plugin loads; the plugin-facing functions below call through it, so
// plugins never hold a token. The same module is shared with remotes as `@omegastar-zero/sdk`.
import { createContext, useContext, useEffect, useMemo, useState } from "react";

import { api, ApiError } from "../api/client";
import { getApi } from "./api";
import type { ApiSpec, Page } from "./types";
import { useAsync } from "./useAsync";

export const SDK_VERSION = "1.0.0";
export const APP_VERSION = "0.1.0";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** A page to open: a page id (`plugin:<id>/<page>` or a layout page id) and its params. */
export interface PageRef {
  kind: string;
  params?: Record<string, string>;
}

/** Every failed call, in the server's error shape plus the HTTP status. */
export interface SdkError {
  status: number;
  code: string;
  message: string;
  hint?: string;
}

/** The signed-in person, as plugins see them. */
export interface Actor {
  personId: string;
  email: string;
  name: string;
  roles: string[];
  admin: boolean;
}

export interface Navigator {
  open(ref: PageRef): void;
  openRecord(kind: string, id: string): void;
  openPluginPage(pageId: string, params?: Record<string, string>): void;
}

export interface PluginStorage {
  get<T>(k: string): T | null;
  set(k: string, v: unknown): void;
  remove(k: string): void;
}

export interface ToastOptions {
  tone?: "neutral" | "good" | "bad";
}

export interface CollectionState<T> {
  items: T[];
  loading: boolean;
  error: SdkError | null;
  more: boolean;
  next(): void;
  refresh(): void;
}

export interface DataState<T> {
  data: T | null;
  loading: boolean;
  error: SdkError | null;
  refresh(): void;
}

export interface RecordState<T> {
  record: T | null;
  loading: boolean;
  error: SdkError | null;
  refresh(): void;
}

/** One config API (`/api/v1/x/<slug>/…`). */
export interface ApiClient {
  list<T = Record<string, unknown>>(collection: string, query?: Record<string, string | number>): Promise<Page<T>>;
  get<T = Record<string, unknown>>(collection: string, id: string): Promise<T>;
  create<T = Record<string, unknown>>(collection: string, body: Record<string, unknown>): Promise<T>;
  update<T = Record<string, unknown>>(collection: string, id: string, patch: Record<string, unknown>): Promise<T>;
  remove(collection: string, id: string): Promise<void>;
  call<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
}

/** What a host implements (version 1). The `use*` members are React hooks and follow the hook rules. */
export interface HostV1 {
  v: 1;
  appVersion: string;
  sdkVersion: string;
  useActor(): Actor | null;
  /** One config-API call: `path` is relative to `/api/v1/x/<slug>/` (e.g. `tasks/<id>`). */
  apiRequest<T>(slug: string, method: HttpMethod, path: string, body?: unknown): Promise<T>;
  /** Calls endpoint or collection `name` with the method its spec declares. */
  apiCall<T>(slug: string, name: string, args?: Record<string, unknown>): Promise<T>;
  useCollection<T>(slug: string, collection: string, query?: Record<string, string | number>): CollectionState<T>;
  useRecord<T>(slug: string, collection: string, id: string | null): RecordState<T>;
  useCoreQuery<T>(path: string, query?: Record<string, string | number | boolean>): DataState<T>;
  /** A core call: `path` is relative to `/api/v1` (e.g. `/people?limit=5`). */
  coreRequest<T>(method: HttpMethod, path: string, body?: unknown): Promise<T>;
  useNavigate(): Navigator;
  usePluginSettings<T>(): T;
  usePluginStorage(): PluginStorage;
  useTheme(): { theme: "light" | "dark" };
  toast(text: string, opts?: ToastOptions): void;
}

/** Where the host is published: a global symbol, so the app and every remote agree without a shared import. */
export const HOST_KEY = Symbol.for("omegastar-zero.host");
const slot = globalThis as unknown as Record<symbol, HostV1 | undefined>;

// ---------- the host side ----------

export const toSdkError = (e: unknown): SdkError => {
  if (e instanceof ApiError) return { status: e.status, code: e.code, message: e.message, hint: e.hint || undefined };
  return { status: 0, code: "client_error", message: e instanceof Error ? e.message : String(e) };
};

/** Paths plugins may call: relative, no `.`/`..` segments, no fragment. */
export function checkRelative(path: string): string {
  const p = path.split("?")[0] ?? "";
  if (path.includes("#") || p.startsWith("/") || p.split("/").some((s) => s === "." || s === "..")) {
    throw new ApiError(0, "bad_request", "That address is not one a plugin can call", path);
  }
  return path;
}

const checkCore = (path: string): string => {
  if (!path.startsWith("/") || path.startsWith("//")) throw new ApiError(0, "bad_request", "Core paths start with one /", path);
  return `/${checkRelative(path.slice(1))}`;
};

function send<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  switch (method) {
    case "GET":
      return api.get<T>(path);
    case "DELETE":
      return api.del<T>(path);
    case "POST":
      return api.post<T>(path, body);
    case "PUT":
      return api.put<T>(path, body);
    default:
      return api.patch<T>(path, body);
  }
}

/** `GET` for collections and query endpoints; the endpoint's own method (default `POST`) otherwise. */
export function methodIn(spec: ApiSpec, name: string): HttpMethod {
  if (spec.collections[name]) return "GET";
  const ep = spec.endpoints?.[name] as { kind?: string; method?: HttpMethod } | undefined;
  if (!ep) throw new ApiError(404, "not_found", `No endpoint "${name}" in API "${spec.slug}"`);
  return ep.kind === "query" ? "GET" : (ep.method ?? "POST");
}

const enc = encodeURIComponent;

export function queryOf(q?: Record<string, unknown>): string {
  const entries = Object.entries(q ?? {}).filter(([, v]) => v !== undefined && v !== null);
  return entries.length > 0 ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : "";
}

/** Which plugin is rendering; the runtime wraps every plugin render in it. */
export interface PluginScopeValue {
  id: string;
  settings: Record<string, unknown>;
}

export const PluginScopeContext = createContext<PluginScopeValue | null>(null);

const apiRequest = <T>(slug: string, method: HttpMethod, path: string, body?: unknown) =>
  send<T>(method, `/api/v1/x/${enc(slug)}/${checkRelative(path)}`, body);

export interface HostDeps {
  me: () => Promise<Actor>;
  navigate: (path: string) => void;
  toast: (text: string, opts?: ToastOptions) => void;
  spec?: (slug: string) => Promise<ApiSpec>;
}

/** The app path of a page: `/p/<page id>?params`. */
export const pagePath = (kind: string, params?: Record<string, string>): string => `/p/${enc(kind)}${queryOf(params)}`;

function useLoad<T>(key: string | null, load: () => Promise<T>): DataState<T> {
  const s = useAsync(key, load);
  return { data: s.data, loading: s.loading, error: s.error ? toSdkError(s.error) : null, refresh: s.refresh };
}

const storagePrefix = (id: string) => `omz.plugin.${id}.`;
const store = () => (typeof localStorage === "undefined" ? null : localStorage);

export function pluginStorage(id: string): PluginStorage {
  const prefix = storagePrefix(id);
  return {
    get<T>(k: string): T | null {
      try {
        const raw = store()?.getItem(prefix + k);
        return raw === null || raw === undefined ? null : (JSON.parse(raw) as T);
      } catch {
        return null;
      }
    },
    set(k, v) {
      store()?.setItem(prefix + k, JSON.stringify(v));
    },
    remove(k) {
      store()?.removeItem(prefix + k);
    },
  };
}

export function createHost(deps: HostDeps): HostV1 {
  const specs = new Map<string, Promise<ApiSpec>>();
  const spec = (slug: string) => {
    let p = specs.get(slug);
    if (!p) {
      p = deps.spec ? deps.spec(slug) : getApi(slug).then((d) => d.spec);
      p.catch(() => specs.delete(slug));
      specs.set(slug, p);
    }
    return p;
  };
  let actor: Promise<Actor | null> | null = null;
  const loadActor = () => (actor ??= deps.me().catch(() => null));
  const apiCall = async <T>(slug: string, name: string, args?: Record<string, unknown>) => {
    const method = methodIn(await spec(slug), name);
    return method === "GET" ? apiRequest<T>(slug, method, `${enc(name)}${queryOf(args)}`) : apiRequest<T>(slug, method, enc(name), args ?? {});
  };
  return {
    v: 1,
    appVersion: APP_VERSION,
    sdkVersion: SDK_VERSION,
    useActor() {
      const [a, setA] = useState<Actor | null>(null);
      useEffect(() => {
        let live = true;
        void loadActor().then((x) => live && setA(x));
        return () => {
          live = false;
        };
      }, []);
      return a;
    },
    apiRequest,
    apiCall,
    useCollection<T>(slug: string, collection: string, query?: Record<string, string | number>) {
      const key = `${slug}\u0000${collection}\u0000${JSON.stringify(query ?? {})}`;
      const [extra, setExtra] = useState<{ key: string; items: T[]; cursor: string | null }>({ key: "", items: [], cursor: null });
      const first = useLoad<Page<T>>(key, () => apiRequest<Page<T>>(slug, "GET", `${enc(collection)}${queryOf(query)}`));
      const more = extra.key === key ? extra : { key, items: [], cursor: first.data?.next_cursor ?? null };
      const cursor = more.items.length > 0 ? more.cursor : (first.data?.next_cursor ?? null);
      return {
        items: [...(first.data?.items ?? []), ...more.items],
        loading: first.loading,
        error: first.error,
        more: cursor !== null,
        next() {
          if (!cursor) return;
          void apiRequest<Page<T>>(slug, "GET", `${enc(collection)}${queryOf({ ...query, cursor })}`).then((p) =>
            setExtra({ key, items: [...more.items, ...p.items], cursor: p.next_cursor }),
          );
        },
        refresh() {
          setExtra({ key: "", items: [], cursor: null });
          first.refresh();
        },
      };
    },
    useRecord<T>(slug: string, collection: string, id: string | null) {
      const s = useLoad<T>(id === null ? null : `${slug}\u0000${collection}\u0000${id}`, () =>
        apiRequest<T>(slug, "GET", `${enc(collection)}/${enc(id ?? "")}`),
      );
      return { record: s.data, loading: s.loading, error: s.error, refresh: s.refresh };
    },
    useCoreQuery<T>(path: string, query?: Record<string, string | number | boolean>) {
      return useLoad<T>(`${path}${queryOf(query)}`, () => send<T>("GET", `/api/v1${checkCore(path)}${queryOf(query)}`));
    },
    coreRequest: <T>(method: HttpMethod, path: string, body?: unknown) => send<T>(method, `/api/v1${checkCore(path)}`, body),
    useNavigate() {
      const scope = useContext(PluginScopeContext);
      const id = scope?.id ?? null;
      return useMemo<Navigator>(
        () => ({
          open: (ref) => deps.navigate(pagePath(ref.kind, ref.params)),
          openRecord: (kind, rid) => deps.navigate(`/${enc(kind)}/${enc(rid)}`),
          openPluginPage(pageId, params) {
            const kind = pageId.startsWith("plugin:") || !id ? pageId : `plugin:${id}/${pageId}`;
            deps.navigate(pagePath(kind, params));
          },
        }),
        [id],
      );
    },
    usePluginSettings<T>() {
      return (useContext(PluginScopeContext)?.settings ?? {}) as T;
    },
    usePluginStorage() {
      const id = useContext(PluginScopeContext)?.id ?? "_app";
      return useMemo(() => pluginStorage(id), [id]);
    },
    useTheme() {
      const dark = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
      const set = typeof document === "undefined" ? null : document.documentElement.dataset.theme;
      return { theme: set === "dark" || (set !== "light" && dark) ? "dark" : "light" };
    },
    toast: (text, opts) => deps.toast(text, opts),
  };
}

/** Publishes `host` for plugins; returns it. */
export function installHost(host: HostV1): HostV1 {
  slot[HOST_KEY] = host;
  return host;
}

// ---------- the plugin side (`@omegastar-zero/sdk`) ----------

/** The host this plugin runs in; throws outside the app. */
export function getHost(): HostV1 {
  const host = slot[HOST_KEY];
  if (!host) throw new Error("@omegastar-zero/sdk: no host is published. Render plugins inside the app.");
  return host;
}

const h = () => getHost();

export function apiClient(slug: string): ApiClient {
  return {
    list: (collection, query) => h().apiRequest(slug, "GET", `${enc(collection)}${queryOf(query)}`),
    get: (collection, id) => h().apiRequest(slug, "GET", `${enc(collection)}/${enc(id)}`),
    create: (collection, body) => h().apiRequest(slug, "POST", enc(collection), body),
    update: (collection, id, patch) => h().apiRequest(slug, "PATCH", `${enc(collection)}/${enc(id)}`, patch),
    remove: (collection, id) => h().apiRequest(slug, "DELETE", `${enc(collection)}/${enc(id)}`),
    call: (name, args) => h().apiCall(slug, name, args),
  };
}

export const useApi = (slug: string): ApiClient => useMemo(() => apiClient(slug), [slug]);
export const useActor = (): Actor | null => getHost().useActor();
export const useCollection = <T>(slug: string, collection: string, query?: Record<string, string | number>) =>
  getHost().useCollection<T>(slug, collection, query);
export const useRecord = <T>(slug: string, collection: string, id: string | null) => getHost().useRecord<T>(slug, collection, id);
export const useCoreQuery = <T>(path: string, query?: Record<string, string | number | boolean>) => getHost().useCoreQuery<T>(path, query);
export const coreRequest = <T>(method: HttpMethod, path: string, body?: unknown) => getHost().coreRequest<T>(method, path, body);
export const useNavigate = (): Navigator => getHost().useNavigate();
export const usePluginSettings = <T = Record<string, unknown>>(): T => getHost().usePluginSettings<T>();
export const usePluginStorage = (): PluginStorage => getHost().usePluginStorage();
export const useTheme = () => getHost().useTheme();
export const toast = (text: string, opts?: ToastOptions): void => getHost().toast(text, opts);
