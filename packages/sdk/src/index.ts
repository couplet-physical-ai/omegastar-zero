// The plugin side of the plugin ↔ host contract (host version 1). The app publishes its host under
// `Symbol.for("omegastar-zero.host")` on `globalThis` before any plugin loads, and shares its own copy of this
// module with every plugin as a Module Federation singleton. Every function here calls through the host, so a
// plugin never holds a token: requests go out as the signed-in person.
import { type ComponentType, createElement, type ReactElement, type ReactNode, useMemo } from "react";

import type {
  Actor,
  ApiClient,
  CheckboxFieldProps,
  CreateEntry,
  CreateFormProps,
  CreateRow,
  Creator,
  FieldAria,
  FieldBinding,
  FieldGroupProps,
  FieldLabelProps,
  FileFieldProps,
  FormActionsProps,
  FormApi,
  FormDialogProps,
  FormFieldProps,
  FormKit,
  FormProps,
  FormValues,
  PickerFieldProps,
  SecretFieldProps,
  SelectFieldProps,
  SubmitButtonProps,
  TextAreaFieldProps,
  TextFieldProps,
  UseFormOptions,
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

export const SDK_VERSION = "1.2.0";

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

function forms(): FormKit {
  const kit = getHost().forms;
  if (!kit) throw new Error("@omegastar-zero/sdk: this app has no shared forms; it needs SDK 1.2 or later.");
  return kit;
}

/** A draft key: the parts that name one form and its record, joined with `/`; empty parts are left out. */
export function formKey(...parts: Array<string | number | null | undefined>): string {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== "")
    .map((part) => String(part).replace(/\//g, "∕"))
    .join("/");
}

/**
 * The app's form. The values stay as a draft in the tab's sessionStorage, never secrets,
 * until a save succeeds or the person cancels.
 * `rules` are checked on the page, and a failed save shows the server's `error.fields` on the fields.
 */
export const useForm = <V extends FormValues, R = unknown>(options: UseFormOptions<V, R>): FormApi<V> => forms().useForm(options);
/** The "Add new …" entry of a custom list: whether to show it, its words, and the create dialog it opens. */
export const useCreateEntry = <T>(creator: Creator<T> | undefined, onCreated: (created: T) => void): CreateEntry =>
  forms().useCreateEntry(creator, onCreated);
/** Several "Add new …" rows in one list, one per creator, and the dialog of the chosen one. */
export const useCreateEntries = <T>(creators: readonly Creator<T>[] | undefined, onCreated: (created: T) => void): { rows: CreateRow[]; open: boolean; dialog: ReactNode } =>
  forms().useCreateEntries(creators, onCreated);
/** A creator of one kind made into a creator of another, such as a team creator that hands back a share principal. */
export function mapCreator<T, U>(creator: Creator<T>, convert: (created: T) => U): Creator<U> {
  const Mapped = ({ initialText, onCreated, onClose }: CreateFormProps<U>): ReactElement =>
    createElement(creator.Form, { initialText, onClose, onCreated: (created: T) => onCreated(convert(created)) });
  return { noun: creator.noun, permission: creator.permission, Form: Mapped };
}
/** `required`, `aria-required`, `aria-invalid` and `aria-describedby` for a hand-drawn control. */
export const fieldAria = (field: FieldBinding): FieldAria => forms().fieldAria(field);
/** The label of a hand-drawn control, with its Required or Optional mark. */
export const FieldLabel = (props: FieldLabelProps): ReactElement => createElement(forms().FieldLabel, props);
/** The error of a hand-drawn control, under it. */
export const FieldError = (props: { field: FieldBinding }): ReactElement => createElement(forms().FieldError, props);

/** A form from `useForm`, with the restored-draft note, the failure that names no field and the error summary on top. */
export function Form<V extends FormValues>(props: FormProps<V>): ReactElement {
  return createElement(forms().Form, props as unknown as FormProps<FormValues>);
}
/** A form in a dialog with Cancel and submit in its footer; closing it another way keeps the draft. */
export function FormDialog<V extends FormValues>(props: FormDialogProps<V>): ReactElement {
  return createElement(forms().FormDialog, props as unknown as FormDialogProps<FormValues>);
}
/** A labelled field around any control: `children` gets the field's id, value, change handler and aria wiring. */
export const FormField = (props: FormFieldProps): ReactElement => createElement(forms().FormField, props);
/** Several controls as one field, such as a checkbox list, under a legend. */
export const FieldGroup = (props: FieldGroupProps): ReactElement => createElement(forms().FieldGroup, props);
export const TextField = (props: TextFieldProps): ReactElement => createElement(forms().TextField, props);
export const TextAreaField = (props: TextAreaFieldProps): ReactElement => createElement(forms().TextAreaField, props);
/** A choice from a list; with `create`, the list ends with "Add new …". */
export const SelectField = (props: SelectFieldProps): ReactElement => createElement(forms().SelectField, props);
export const CheckboxField = (props: CheckboxFieldProps): ReactElement => createElement(forms().CheckboxField, props);
export const DateField = (props: Omit<TextFieldProps, "type"> & { withTime?: boolean }): ReactElement => createElement(forms().DateField, props);
/** A password, token or key: masked and never stored in the draft. */
export const SecretField = (props: SecretFieldProps): ReactElement => createElement(forms().SecretField, props);
/** People chosen with the app's people picker. */
export const PickerField = (props: PickerFieldProps): ReactElement => createElement(forms().PickerField, props);
export const FileField = (props: FileFieldProps): ReactElement => createElement(forms().FileField, props);
/** Extra buttons, Cancel (which forgets the draft) and submit. */
export const FormActions = (props: FormActionsProps): ReactElement => createElement(forms().FormActions, props);
export const SubmitButton = (props: SubmitButtonProps): ReactElement => createElement(forms().SubmitButton, props);
