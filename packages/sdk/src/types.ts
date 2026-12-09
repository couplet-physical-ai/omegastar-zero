// Wire shapes plugins see. They match the server's JSON and the app's own types.

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** A page of a list: pass `next_cursor` back as `cursor` for the next one; `null` marks the last page. */
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export type QueryOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "contains" | "starts_with" | "is_null" | "not_null";

export interface Condition {
  field: string;
  op: QueryOp;
  value?: unknown;
}

/** The body of `POST /api/v1/x/<slug>/_query`. Conditions are ANDed. */
export interface QueryBody {
  where: Condition[];
  q?: string;
  sort?: string;
  limit?: number;
  cursor?: string;
}

/** One write of `POST /api/v1/x/<slug>/_batch`. A later op may name an earlier create's record as `"$ref:<ref>"`. */
export type BatchOp =
  | { op: "create"; data: Record<string, unknown>; ref?: string }
  | { op: "update"; id: string; patch: Record<string, unknown>; expect?: Record<string, unknown> }
  | { op: "delete"; id: string; expect?: Record<string, unknown> };

/** A page to open: a page id (`plugin:<id>/<page>` or a layout page id) and its params. */
export interface PageRef {
  kind: string;
  params?: Record<string, string>;
}

/** Every failed call, in the server's error shape plus the HTTP status (0 when the request never left). */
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
  /** A page of this plugin by its page id, or any page by its full `plugin:<id>/<page>` id. */
  openPluginPage(pageId: string, params?: Record<string, string>): void;
}

/** Small per-plugin storage in the browser, kept apart from other plugins. */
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
  /** Whether another page exists; `next()` loads it and appends its items. */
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

/** One config API (`/api/v1/x/<slug>`): its records, a query, and batched writes. */
export interface ApiClient {
  list<T = Record<string, unknown>>(query?: Record<string, string | number>): Promise<Page<T>>;
  query<T = Record<string, unknown>>(body: QueryBody): Promise<Page<T>>;
  get<T = Record<string, unknown>>(id: string): Promise<T>;
  create<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<T>;
  update<T = Record<string, unknown>>(id: string, patch: Record<string, unknown>): Promise<T>;
  remove(id: string): Promise<void>;
  batch(ops: BatchOp[], note?: string): Promise<{ results: { op: string; item: unknown }[] }>;
}

/** What a host implements (version 1). The `use*` members are React hooks and follow the hook rules. */
export interface HostV1 {
  v: 1;
  appVersion: string;
  sdkVersion: string;
  useActor(): Actor | null;
  /** One config-API call: `path` is relative to `/api/v1/x/<slug>/` (`""` for the list, `<id>`, `_query`, `_batch`). */
  apiRequest<T>(slug: string, method: HttpMethod, path: string, body?: unknown): Promise<T>;
  useCollection<T>(slug: string, query?: Record<string, string | number>): CollectionState<T>;
  useRecord<T>(slug: string, id: string | null): RecordState<T>;
  useCoreQuery<T>(path: string, query?: Record<string, string | number | boolean>): DataState<T>;
  /** A core call: `path` is relative to `/api/v1` (e.g. `/people?limit=5`). */
  coreRequest<T>(method: HttpMethod, path: string, body?: unknown): Promise<T>;
  useNavigate(): Navigator;
  usePluginSettings<T>(): T;
  usePluginStorage(): PluginStorage;
  useTheme(): { theme: "light" | "dark" };
  toast(text: string, opts?: ToastOptions): void;
}

/** A node of the layout: the page or section that renders the plugin. */
export interface LayoutNode {
  id: string;
  title?: string;
  label?: string;
  icon?: string;
  description?: string;
  component?: string;
  params?: Record<string, string>;
  props?: Record<string, unknown>;
}

/** Props of a plugin's page expose (`kind: "page"`). */
export interface PluginPageProps {
  node: LayoutNode;
  params: Record<string, string>;
  visible: boolean;
  space: { id: string; title: string };
  setParams(params: Record<string, string>): void;
  setTitle(title: string): void;
  open(ref: PageRef): void;
}

/** Props of a plugin's section or widget expose, placed on a no-code page. */
export interface PluginSectionProps {
  node: LayoutNode;
  page: string;
  params: Record<string, string>;
}
