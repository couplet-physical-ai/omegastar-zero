// Wire shapes plugins see. They match the server's JSON and the app's own types.
import type { ComponentType, TextareaHTMLAttributes } from "react";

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

/** What a mention points at; `person` and `doc` today, others as modules add them. */
export type MentionKind = "person" | "doc" | "task" | (string & {});

/** One mention in stored text, `@[label](kind:id)`. */
export interface Mention {
  kind: MentionKind;
  id: string;
  /** The name shown after `@`. */
  label: string;
}

/** A mention as it sits in shown text: `@Label` from `start` up to, not including, `end`. */
export interface PlacedMention extends Mention {
  start: number;
  end: number;
}

/** A person as the people picker shows them. */
export interface PersonRef {
  id: string;
  name: string;
  email: string;
  /** An API path to the photo. */
  photo_url: string;
  title?: string | null;
}

/** One result of `searchMentions`. */
export interface MentionHit {
  kind: MentionKind;
  id: string;
  label: string;
  /** A person's email, or the space a page is in. */
  detail: string;
  /** App path that opens it. */
  url: string;
  /** What to store for this mention, `@[label](kind:id)`. */
  markup: string;
}

export interface MentionSearchOptions {
  /** Kinds in result order; default every kind the person may read. */
  kinds?: MentionKind[];
  /** Results per page, 1 to 50; default 20. */
  limit?: number;
  cursor?: string;
}

export interface MentionNotifyInput {
  /** Text with mentions in it; each person it mentions is told once. */
  text: string;
  /** App path the notification opens, where the text is. */
  url: string;
  /** What the text is in: "Ada mentioned you in <title>". */
  title?: string;
}

export interface MentionNotifyResult {
  notified: string[];
  /** Mentioned but not told: the writer, people not in the directory or inactive, or while notifications are off. */
  skipped: string[];
}

export interface PeoplePickerProps {
  /** The chosen people: ids, or lowercase emails with `by="email"`. */
  value: readonly string[];
  onChange: (value: string[]) => void;
  /** Accessible name of the search field. */
  label: string;
  /** Many people (the default), or one that a new pick replaces. */
  multiple?: boolean;
  by?: "id" | "email";
  id?: string;
  placeholder?: string;
  /** Ids or lowercase emails not to offer. */
  exclude?: ReadonlySet<string>;
  /** Where to look people up; default the directory. */
  source?: (query: string) => Promise<PersonRef[]>;
  disabled?: boolean;
  /** What a disabled picker with nobody chosen says. */
  emptyLabel?: string;
  autoFocus?: boolean;
}

export interface MentionInputProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "defaultValue"> {
  /** The stored text, with mentions as `@[Name](person:<id>)`. */
  value: string;
  onChange: (value: string) => void;
  source?: (query: string) => Promise<PersonRef[]>;
}

export interface MentionTextProps {
  /** Stored text; each mention shows as `@Name`, a link to the person or page. */
  text: string;
  /** Takes plain clicks on a mention; in the app it defaults to opening the path in the app. */
  onOpen?: (path: string) => void;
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
  /** The app's people picker (SDK 1.1). */
  PeoplePicker?: ComponentType<PeoplePickerProps>;
  /** The app's textarea with `@` mentions (SDK 1.1). */
  MentionInput?: ComponentType<MentionInputProps>;
  /** The app's rendering of stored text with mentions (SDK 1.1). */
  MentionText?: ComponentType<MentionTextProps>;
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
