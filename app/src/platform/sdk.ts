// The plugin ↔ host contract (`@omegastar-zero/sdk`, host version 1). The app publishes its host under
// `Symbol.for("omegastar-zero.host")` on `globalThis` before any plugin loads; the plugin-facing functions below call through it, so
// plugins never hold a token. The same module is shared with remotes as `@omegastar-zero/sdk`.
import { type ComponentType, createContext, createElement, type ReactElement, type ReactNode, useContext, useEffect, useMemo, useState } from "react";

import { api, ApiError } from "../api/client";
import * as uiForm from "../ui/form";
import * as uiMentions from "../ui/mentions";
import * as uiPeople from "../ui/people";
import type { PersonRef as UiPersonRef } from "../ui/peopleSearch";
import type { BatchOp, Page, QueryBody } from "./types";
import { useAsync } from "./useAsync";

export const SDK_VERSION = "1.2.0";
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
  fields?: Record<string, string>;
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

export type MentionKind = uiMentions.MentionKind;
export type Mention = uiMentions.Mention;
export type PlacedMention = uiMentions.PlacedMention;
export type PersonRef = UiPersonRef;
export type PeoplePickerProps = uiPeople.PeoplePickerProps;
export type MentionInputProps = uiPeople.MentionInputProps;
export type MentionTextProps = uiPeople.MentionTextProps;

export type FormValues = uiForm.FormValues;
export type Format = uiForm.Format;
export type FieldRule<V extends FormValues = FormValues> = uiForm.FieldRule<V>;
export type FormRules<V extends FormValues = FormValues> = uiForm.FormRules<V>;
export type UseFormOptions<V extends FormValues, R = unknown> = uiForm.UseFormOptions<V, R>;
export type FieldBinding<T = unknown> = uiForm.FieldBinding<T>;
export type InputProps = uiForm.InputProps;
export type FieldOptions = uiForm.FieldOptions;
export type FieldInfo = uiForm.FieldInfo;
export type FormFailure = uiForm.FormFailure;
export type FormApi<V extends FormValues = FormValues> = uiForm.FormApi<V>;
export type SelectOption = { value: string; label: string };
export type CreateFormProps<T> = uiForm.CreateFormProps<T>;
export type Creator<T> = uiForm.Creator<T>;
export type CreateEntry = uiForm.CreateEntry;
export type FormProps<V extends FormValues = FormValues> = uiForm.FormProps<V>;
export type CheckboxFieldProps = uiForm.CheckboxFieldProps;
export type TextFieldProps = uiForm.TextFieldProps;
export type TextAreaFieldProps = uiForm.TextAreaFieldProps;
export type SelectFieldProps = uiForm.SelectFieldProps;
export type SecretFieldProps = uiForm.SecretFieldProps;
export type PickerFieldProps = uiForm.PickerFieldProps;
export type FileFieldProps = uiForm.FileFieldProps;
export type FormFieldProps = uiForm.FormFieldProps;
export type FieldGroupProps = uiForm.FieldGroupProps;
export type CreateRow = uiForm.CreateRow;
export type FieldAria = ReturnType<typeof uiForm.fieldAria>;
export interface FieldLabelProps {
  field: FieldBinding;
  children: ReactNode;
  className?: string;
}
export type FormActionsProps = uiForm.FormActionsProps;
export type SubmitButtonProps = uiForm.SubmitButtonProps;
export type FormDialogProps<V extends FormValues = FormValues> = uiForm.FormDialogProps<V>;

/** The app's form engine and fields, shared with plugins (SDK 1.2). */
export interface FormKit {
  useForm<V extends FormValues, R = unknown>(options: UseFormOptions<V, R>): FormApi<V>;
  useCreateEntry<T>(creator: Creator<T> | undefined, onCreated: (created: T) => void): CreateEntry;
  useCreateEntries<T>(creators: readonly Creator<T>[] | undefined, onCreated: (created: T) => void): { rows: CreateRow[]; open: boolean; dialog: ReactNode };
  fieldAria(field: FieldBinding): FieldAria;
  FieldLabel: ComponentType<FieldLabelProps>;
  FieldError: ComponentType<{ field: FieldBinding }>;
  Form: ComponentType<FormProps<FormValues>>;
  FormField: ComponentType<FormFieldProps>;
  FieldGroup: ComponentType<FieldGroupProps>;
  TextField: ComponentType<TextFieldProps>;
  TextAreaField: ComponentType<TextAreaFieldProps>;
  SelectField: ComponentType<SelectFieldProps>;
  CheckboxField: ComponentType<CheckboxFieldProps>;
  DateField: ComponentType<Omit<TextFieldProps, "type"> & { withTime?: boolean }>;
  SecretField: ComponentType<SecretFieldProps>;
  PickerField: ComponentType<PickerFieldProps>;
  FileField: ComponentType<FileFieldProps>;
  FormActions: ComponentType<FormActionsProps>;
  SubmitButton: ComponentType<SubmitButtonProps>;
  FormDialog: ComponentType<FormDialogProps<FormValues>>;
}

/** One result of `mentions.search`. */
export interface MentionHit {
  kind: MentionKind;
  id: string;
  label: string;
  detail: string;
  url: string;
  markup: string;
}

export interface MentionSearchOptions {
  kinds?: MentionKind[];
  limit?: number;
  cursor?: string;
}

export interface MentionNotifyInput {
  text: string;
  url: string;
  title?: string;
}

export interface MentionNotifyResult {
  notified: string[];
  skipped: string[];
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
  PeoplePicker?: ComponentType<PeoplePickerProps>;
  MentionInput?: ComponentType<MentionInputProps>;
  MentionText?: ComponentType<MentionTextProps>;
  forms?: FormKit;
}

/** Where the host is published: a global symbol, so the app and every remote agree without a shared import. */
export const HOST_KEY = Symbol.for("omegastar-zero.host");
const slot = globalThis as unknown as Record<symbol, HostV1 | undefined>;


export const toSdkError = (e: unknown): SdkError => {
  if (e instanceof ApiError) {
    const fields = Object.keys(e.fields).length > 0 ? { fields: { ...e.fields } } : {};
    return { status: e.status, code: e.code, message: e.message, hint: e.hint || undefined, ...fields };
  }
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

const apiRequest = <T>(slug: string, method: HttpMethod, path: string, body?: unknown) => {
  const rest = checkRelative(path);
  const sep = rest === "" || rest.startsWith("?") ? "" : "/";
  return send<T>(method, `/api/v1/x/${enc(slug)}${sep}${rest}`, body);
};

export interface HostDeps {
  me: () => Promise<Actor>;
  navigate: (path: string) => void;
  toast: (text: string, opts?: ToastOptions) => void;
}

/** The app path of a page: `/p/<page id>?params`. */
export const pagePath = (kind: string, params?: Record<string, string>): string => `/p/${enc(kind)}${queryOf(params)}`;

/**
 * Whether two app paths open the same page. Links write a platform page's id encoded (`/p/plugin%3Aacme%2Fmain`).
 * An address, a toast or a notification may give it as typed (`/p/plugin:acme/main`). Both name one page.
 */
export function samePage(a: string, b: string): boolean {
  return a === b || canonical(a) === canonical(b);
}

function canonical(path: string): string {
  if (!path.startsWith("/p/")) return path;
  const [rest = "", query] = path.slice(3).split("?", 2);
  try {
    return `/p/${enc(decodeURIComponent(rest))}${query === undefined ? "" : `?${query}`}`;
  } catch {
    return path;
  }
}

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

/** A plugin's drafts live under its own id, so two plugins never share a form key. */
const pluginKey = (id: string | undefined, key: string | null): string | null => (key === null ? null : `${uiForm.formKey("plugin", id ?? "_app")}/${key}`);

function usePluginForm<V extends FormValues, R = unknown>(options: UseFormOptions<V, R>): FormApi<V> {
  const id = useContext(PluginScopeContext)?.id;
  return uiForm.useForm({ ...options, formKey: pluginKey(id, options.formKey) });
}

/** The form kit plugins get: the app's own, with draft keys kept apart per plugin. */
export const formKit: FormKit = {
  useForm: usePluginForm,
  useCreateEntry: uiForm.useCreateEntry,
  useCreateEntries: uiForm.useCreateEntries,
  fieldAria: uiForm.fieldAria,
  FieldLabel: uiForm.FieldLabel,
  FieldError: uiForm.FieldError,
  Form: uiForm.Form as ComponentType<FormProps<FormValues>>,
  FormField: uiForm.FormField,
  FieldGroup: uiForm.FieldGroup,
  TextField: uiForm.TextField,
  TextAreaField: uiForm.TextAreaField,
  SelectField: uiForm.SelectField,
  CheckboxField: uiForm.CheckboxField,
  DateField: uiForm.DateField,
  SecretField: uiForm.SecretField,
  PickerField: uiForm.PickerField,
  FileField: uiForm.FileField,
  FormActions: uiForm.FormActions,
  SubmitButton: uiForm.SubmitButton,
  FormDialog: uiForm.FormDialog as ComponentType<FormDialogProps<FormValues>>,
};

export function createHost(deps: HostDeps): HostV1 {
  let actor: Promise<Actor | null> | null = null;
  const loadActor = () => (actor ??= deps.me().catch(() => null));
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
    useCollection<T>(slug: string, query?: Record<string, string | number>) {
      const key = `${slug}\u0000${JSON.stringify(query ?? {})}`;
      const [extra, setExtra] = useState<{ key: string; items: T[]; cursor: string | null }>({ key: "", items: [], cursor: null });
      const first = useLoad<Page<T>>(key, () => apiRequest<Page<T>>(slug, "GET", queryOf(query)));
      const more = extra.key === key ? extra : { key, items: [], cursor: first.data?.next_cursor ?? null };
      const cursor = more.items.length > 0 ? more.cursor : (first.data?.next_cursor ?? null);
      return {
        items: [...(first.data?.items ?? []), ...more.items],
        loading: first.loading,
        error: first.error,
        more: cursor !== null,
        next() {
          if (!cursor) return;
          void apiRequest<Page<T>>(slug, "GET", queryOf({ ...query, cursor })).then((p) =>
            setExtra({ key, items: [...more.items, ...p.items], cursor: p.next_cursor }),
          );
        },
        refresh() {
          setExtra({ key: "", items: [], cursor: null });
          first.refresh();
        },
      };
    },
    useRecord<T>(slug: string, id: string | null) {
      const s = useLoad<T>(id === null ? null : `${slug}\u0000${id}`, () => apiRequest<T>(slug, "GET", enc(id ?? "")));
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
    PeoplePicker: uiPeople.PeoplePicker,
    MentionInput: uiPeople.MentionInput,
    MentionText: (props) => createElement(uiPeople.MentionText, { onOpen: deps.navigate, ...props }),
    forms: formKit,
  };
}

/** Publishes `host` for plugins; returns it. */
export function installHost(host: HostV1): HostV1 {
  slot[HOST_KEY] = host;
  return host;
}


/** The host this plugin runs in; throws outside the app. */
export function getHost(): HostV1 {
  const host = slot[HOST_KEY];
  if (!host) throw new Error("@omegastar-zero/sdk: no host is published. Render plugins inside the app.");
  return host;
}

const h = () => getHost();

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

export const useApi = (slug: string): ApiClient => useMemo(() => apiClient(slug), [slug]);
export const useActor = (): Actor | null => getHost().useActor();
export const useCollection = <T>(slug: string, query?: Record<string, string | number>) => getHost().useCollection<T>(slug, query);
export const useRecord = <T>(slug: string, id: string | null) => getHost().useRecord<T>(slug, id);
export const useCoreQuery = <T>(path: string, query?: Record<string, string | number | boolean>) => getHost().useCoreQuery<T>(path, query);
export const coreRequest = <T>(method: HttpMethod, path: string, body?: unknown) => getHost().coreRequest<T>(method, path, body);
export const useNavigate = (): Navigator => getHost().useNavigate();
export const usePluginSettings = <T = Record<string, unknown>>(): T => getHost().usePluginSettings<T>();
export const usePluginStorage = (): PluginStorage => getHost().usePluginStorage();
export const useTheme = () => getHost().useTheme();
export const toast = (text: string, opts?: ToastOptions): void => getHost().toast(text, opts);

export const mentionMarkup = uiMentions.mentionMarkup;
export const parseMentions = uiMentions.parseMentions;
export const extractMentions = uiMentions.extractMentions;
export const mentionsToPlainText = uiMentions.mentionsToPlainText;
export const searchMentions = (q: string, opts: MentionSearchOptions = {}): Promise<Page<MentionHit>> =>
  getHost().coreRequest("GET", `/mentions/search${queryOf({ q, kinds: opts.kinds?.join(","), limit: opts.limit, cursor: opts.cursor })}`);
export const notifyMentions = (input: MentionNotifyInput): Promise<MentionNotifyResult> => getHost().coreRequest("POST", "/mentions/notify", input);

function hostPart<P>(part: ComponentType<P> | undefined, name: string): ComponentType<P> {
  if (!part) throw new Error(`@omegastar-zero/sdk: this app has no ${name}; it needs SDK 1.1 or later.`);
  return part;
}

export function PeoplePicker(props: PeoplePickerProps): ReactElement {
  return createElement(hostPart(getHost().PeoplePicker, "PeoplePicker"), props);
}
export function MentionInput(props: MentionInputProps): ReactElement {
  return createElement(hostPart(getHost().MentionInput, "MentionInput"), props);
}
export function MentionText(props: MentionTextProps): ReactElement {
  return createElement(hostPart(getHost().MentionText, "MentionText"), props);
}

function forms(): FormKit {
  const kit = getHost().forms;
  if (!kit) throw new Error("@omegastar-zero/sdk: this app has no shared forms; it needs SDK 1.2 or later.");
  return kit;
}

export const formKey = uiForm.formKey;
export const useForm = <V extends FormValues, R = unknown>(options: UseFormOptions<V, R>): FormApi<V> => forms().useForm(options);
export const useCreateEntry = <T>(creator: Creator<T> | undefined, onCreated: (created: T) => void): CreateEntry => forms().useCreateEntry(creator, onCreated);
export const useCreateEntries = <T>(creators: readonly Creator<T>[] | undefined, onCreated: (created: T) => void): { rows: CreateRow[]; open: boolean; dialog: ReactNode } =>
  forms().useCreateEntries(creators, onCreated);
export const mapCreator = uiForm.mapCreator;
export const fieldAria = (field: FieldBinding): FieldAria => forms().fieldAria(field);
export const FieldLabel = (props: FieldLabelProps): ReactElement => createElement(forms().FieldLabel, props);
export const FieldError = (props: { field: FieldBinding }): ReactElement => createElement(forms().FieldError, props);
export function Form<V extends FormValues>(props: FormProps<V>): ReactElement {
  return createElement(forms().Form, props as unknown as FormProps<FormValues>);
}
export function FormDialog<V extends FormValues>(props: FormDialogProps<V>): ReactElement {
  return createElement(forms().FormDialog, props as unknown as FormDialogProps<FormValues>);
}
export const FormField = (props: FormFieldProps): ReactElement => createElement(forms().FormField, props);
export const FieldGroup = (props: FieldGroupProps): ReactElement => createElement(forms().FieldGroup, props);
export const TextField = (props: TextFieldProps): ReactElement => createElement(forms().TextField, props);
export const TextAreaField = (props: TextAreaFieldProps): ReactElement => createElement(forms().TextAreaField, props);
export const SelectField = (props: SelectFieldProps): ReactElement => createElement(forms().SelectField, props);
export const CheckboxField = (props: CheckboxFieldProps): ReactElement => createElement(forms().CheckboxField, props);
export const DateField = (props: Omit<TextFieldProps, "type"> & { withTime?: boolean }): ReactElement => createElement(forms().DateField, props);
export const SecretField = (props: SecretFieldProps): ReactElement => createElement(forms().SecretField, props);
export const PickerField = (props: PickerFieldProps): ReactElement => createElement(forms().PickerField, props);
export const FileField = (props: FileFieldProps): ReactElement => createElement(forms().FileField, props);
export const FormActions = (props: FormActionsProps): ReactElement => createElement(forms().FormActions, props);
export const SubmitButton = (props: SubmitButtonProps): ReactElement => createElement(forms().SubmitButton, props);
