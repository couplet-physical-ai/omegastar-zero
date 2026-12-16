// The plugin side of the plugin ↔ host contract (host version 1). The app publishes its host under
// `Symbol.for("omegastar-zero.host")` on `globalThis` before any plugin loads, and shares its own copy of this
// module with every plugin as a Module Federation singleton. Every function here calls through the host, so a
// plugin never holds a token: requests go out as the signed-in person.
import { type ComponentType, createElement, type ReactElement, useMemo } from "react";

import type {
  Actor,
  ApiClient,
  CollectionState,
  DataState,
  HostV1,
  HttpMethod,
  MentionHit,
  MentionInputProps,
  MentionNotifyInput,
  MentionNotifyResult,
  MentionSearchOptions,
  MentionTextProps,
  Navigator,
  Page,
  PeoplePickerProps,
  PluginStorage,
  RecordState,
  ToastOptions,
} from "./types";

export type * from "./types";
export { extractMentions, mentionMarkup, mentionsToPlainText, parseMentions } from "./mentions";

export const SDK_VERSION = "1.1.0";

/** Where the host is published: a global symbol, so the app and every remote agree without a shared import. */
export const HOST_KEY = Symbol.for("omegastar-zero.host");

const slot = globalThis as unknown as Record<symbol, HostV1 | undefined>;

/** The host this plugin runs in; throws outside the app. */
export function getHost(): HostV1 {
  const host = slot[HOST_KEY];
  if (!host) throw new Error("@omegastar-zero/sdk: no host is published. Render plugins inside the app.");
  return host;
}

/** Publishes `host`, as the app does; tests and previews use it to render a plugin outside the app. */
export function installHost(host: HostV1): HostV1 {
  slot[HOST_KEY] = host;
  return host;
}

/** The query string of `q`, leaving out null and undefined values; `""` when nothing is left. */
export function queryOf(q?: Record<string, unknown>): string {
  const entries = Object.entries(q ?? {}).filter(([, v]) => v !== undefined && v !== null);
  return entries.length > 0 ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : "";
}

const enc = encodeURIComponent;

const h = () => getHost();

/** A client for the config API `slug`. */
export function apiClient(slug: string): ApiClient {
  return {
    list: (query) => h().apiRequest(slug, "GET", queryOf(query)),
    query: (body) => h().apiRequest(slug, "POST", "_query", body),
    get: (id) => h().apiRequest(slug, "GET", enc(id)),
    create: (body) => h().apiRequest(slug, "POST", "", body),
    update: (id, patch) => h().apiRequest(slug, "PATCH", enc(id), patch),
    remove: (id) => h().apiRequest(slug, "DELETE", enc(id)),
    batch: (ops, note) => h().apiRequest(slug, "POST", "_batch", note ? { ops, note } : { ops }),
  };
}

/** The client for the config API `slug`, stable across renders. */
export const useApi = (slug: string): ApiClient => useMemo(() => apiClient(slug), [slug]);
/** The signed-in person; `null` while loading. */
export const useActor = (): Actor | null => getHost().useActor();
/** The records of the config API `slug`, a page at a time. */
export const useCollection = <T>(slug: string, query?: Record<string, string | number>): CollectionState<T> =>
  getHost().useCollection<T>(slug, query);
/** One record of the config API `slug`; `id` null loads nothing. */
export const useRecord = <T>(slug: string, id: string | null): RecordState<T> => getHost().useRecord<T>(slug, id);
/** A `GET` of a core path relative to `/api/v1`, such as `/people`. */
export const useCoreQuery = <T>(path: string, query?: Record<string, string | number | boolean>): DataState<T> =>
  getHost().useCoreQuery<T>(path, query);
/** Any call to a core path relative to `/api/v1`. */
export const coreRequest = <T>(method: HttpMethod, path: string, body?: unknown): Promise<T> =>
  getHost().coreRequest<T>(method, path, body);
export const useNavigate = (): Navigator => getHost().useNavigate();
/** The settings an admin gave this plugin. */
export const usePluginSettings = <T = Record<string, unknown>>(): T => getHost().usePluginSettings<T>();
export const usePluginStorage = (): PluginStorage => getHost().usePluginStorage();
export const useTheme = (): { theme: "light" | "dark" } => getHost().useTheme();
/** A short message in the app's toast stack. */
export const toast = (text: string, opts?: ToastOptions): void => getHost().toast(text, opts);

/** People, pages and tasks to mention, best match first, as the signed-in person may see them (`mentions.search`). */
export const searchMentions = (q: string, opts: MentionSearchOptions = {}): Promise<Page<MentionHit>> =>
  getHost().coreRequest("GET", `/mentions/search${queryOf({ q, kinds: opts.kinds?.join(","), limit: opts.limit, cursor: opts.cursor })}`);
/** Tells the people `input.text` mentions, as the signed-in person (`mentions.notify`). */
export const notifyMentions = (input: MentionNotifyInput): Promise<MentionNotifyResult> =>
  getHost().coreRequest("POST", "/mentions/notify", input);

function hostPart<P>(part: ComponentType<P> | undefined, name: string): ComponentType<P> {
  if (!part) throw new Error(`@omegastar-zero/sdk: this app has no ${name}; it needs SDK 1.1 or later.`);
  return part;
}

/** The app's people picker: search the directory, pick one person or several as chips. */
export function PeoplePicker(props: PeoplePickerProps): ReactElement {
  return createElement(hostPart(getHost().PeoplePicker, "PeoplePicker"), props);
}
/** A textarea where typing `@` offers people; its value keeps mentions as `@[Name](person:<id>)`. */
export function MentionInput(props: MentionInputProps): ReactElement {
  return createElement(hostPart(getHost().MentionInput, "MentionInput"), props);
}
/** Stored text with each mention shown as `@Name`, a link to the person or page. */
export function MentionText(props: MentionTextProps): ReactElement {
  return createElement(hostPart(getHost().MentionText, "MentionText"), props);
}
