// Wire shapes plugins see. They match the server's JSON and the app's own types.
import type { ChangeEvent, ComponentType, FormEvent, ReactNode, RefObject, TextareaHTMLAttributes } from "react";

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
  | { op: "create"; data: object; ref?: string }
  | { op: "update"; id: string; patch: object; expect?: Record<string, unknown> }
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
  /** Body field name to message, when the server names the fields that failed validation. */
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
  /** `body` is any object, so form values typed by an interface fit without a cast. */
  create<T = Record<string, unknown>>(body: object): Promise<T>;
  update<T = Record<string, unknown>>(id: string, patch: object): Promise<T>;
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
  /** Ends the list with "Add new person…" for people who may create one (SDK 1.2). */
  create?: Creator<PersonRef>;
  /** Sets `aria-invalid` on the search field (SDK 1.2). */
  invalid?: boolean;
  /** Ids for the search field's `aria-describedby` (SDK 1.2). */
  describedBy?: string;
  /** Sets `aria-required` on the search field (SDK 1.2). */
  required?: boolean;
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
  /** The app's shared form: drafts, rules, inline errors, Add new in lists (SDK 1.2). */
  forms?: FormKit;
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

/** A form's values by field name. `any` rather than `unknown`, so an interface without an index signature fits. */
export type FormValues = Record<string, any>;

export type Format = "email" | "url" | "slug" | "hostname" | "uuid" | "date" | "integer";

/** What a value must be before the form sends it; mirror the server's own checks. */
export interface FieldRule<V extends FormValues = FormValues> {
  label?: string;
  /** A value is needed; a function makes it depend on the other values. */
  required?: boolean | ((values: V) => boolean);
  requiredMessage?: string;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  format?: Format;
  pattern?: RegExp;
  /** The message when `pattern` or `format` does not match. */
  message?: string;
  /** Any other check: a message when the value is wrong. */
  check?: (value: unknown, values: V) => string | null | undefined;
}

export type FormRules<V extends FormValues = FormValues> = { readonly [K in keyof V & string]?: FieldRule<V> };

export interface UseFormOptions<V extends FormValues, R = unknown> {
  /** Where the draft lives, such as `formKey("orders", "new")`; the app adds the plugin's id. Null keeps no draft. */
  formKey: string | null;
  initial: V;
  rules?: FormRules<V>;
  /** Fields never stored, besides password inputs and names that read as secrets. */
  secret?: readonly (keyof V & string)[];
  /** Sends the values; a thrown error shows on the form and the values stay. */
  onSubmit: (values: V) => Promise<R> | R;
  onSuccess?: (result: R, values: V) => void;
  /** Request body field to form field, where the names differ. */
  serverFields?: Readonly<Record<string, string>>;
  /** Error code to the form field it is about, for answers that name no field. */
  serverCodes?: Readonly<Record<string, string>>;
  afterSuccess?: "keep" | "reset";
  /** Follow `initial` while nothing was typed, for an inline editor of a record that changes live. */
  followInitial?: boolean;
}

export interface FieldBinding<T = unknown> {
  id: string;
  name: string;
  value: T;
  onChange: (value: T) => void;
  onBlur: () => void;
  error: string | undefined;
  required: boolean;
  maxLength: number | undefined;
  describedBy: string | undefined;
}

export interface InputProps {
  id: string;
  name: string;
  value: string;
  onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => void;
  onBlur: () => void;
  maxLength: number | undefined;
  required: boolean;
  "aria-invalid": true | undefined;
  "aria-describedby": string | undefined;
  "aria-required": true | undefined;
}

export interface FieldOptions {
  hint?: boolean;
}

export interface FieldInfo {
  label?: string;
  secret?: boolean;
}

export interface FormFailure {
  fields: Record<string, string>;
  message: string | null;
}

/** One form's state and actions, from `useForm`. */
export interface FormApi<V extends FormValues = FormValues> {
  id: string;
  formKey: string | null;
  values: V;
  errors: Readonly<Partial<Record<keyof V & string, string>>>;
  message: string | null;
  submitting: boolean;
  restored: boolean;
  dirty: boolean;
  fileHints: Readonly<Record<string, string>>;
  set<K extends keyof V & string>(name: K, value: V[K]): void;
  /** Several values at once; given a function, it gets the latest values. */
  patch(values: Partial<V> | ((values: V) => Partial<V>)): void;
  field<K extends keyof V & string>(name: K, options?: FieldOptions): FieldBinding<V[K]>;
  input(name: keyof V & string, options?: FieldOptions): InputProps;
  register(name: string, info: FieldInfo): void;
  check(): boolean;
  submit(event?: FormEvent): Promise<boolean>;
  fail(error: unknown): FormFailure;
  setError(name: keyof V & string, message: string | null): void;
  discard(): void;
  reset(values?: V): void;
  order: readonly string[];
  labels: Readonly<Record<string, string>>;
  formProps: { id: string; ref: RefObject<HTMLFormElement | null>; noValidate: true; onSubmit: (event: FormEvent) => void };
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface CreateFormProps<T> {
  initialText: string;
  onCreated: (created: T) => void;
  onClose: () => void;
}

/** How a list creates one more of what it lists: the entry reads "Add new <noun>…". */
export interface Creator<T> {
  noun: string;
  permission: string | readonly string[];
  Form: ComponentType<CreateFormProps<T>>;
}

export interface CreateEntry {
  allowed: boolean;
  label: string;
  start: (text?: string) => void;
  open: boolean;
  dialog: ReactNode;
}

/** One "Add new …" row of a list that creates several kinds of thing. */
export interface CreateRow {
  allowed: boolean;
  label: string;
  start: (text?: string) => void;
}

/** The attributes a hand-drawn control takes from its field. */
export interface FieldAria {
  required: boolean;
  "aria-invalid": true | undefined;
  "aria-describedby": string | undefined;
  "aria-required": true | undefined;
}

export interface FieldLabelProps {
  field: FieldBinding;
  children: ReactNode;
  className?: string;
}

export interface FormProps<V extends FormValues = FormValues> {
  form: FormApi<V>;
  children?: ReactNode | ((form: FormApi<V>) => ReactNode);
  className?: string;
  summary?: "auto" | "always" | "never";
  /** Say so when a draft filled the form (the default). */
  restoredNote?: boolean;
  "aria-label"?: string;
}

export interface CheckboxFieldProps {
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  form?: FormApi<never>;
}

export interface TextFieldProps extends CheckboxFieldProps {
  type?: "text" | "email" | "url" | "tel" | "number" | "search" | "date" | "datetime-local" | "time";
  placeholder?: string;
  autoComplete?: string;
  autoCapitalize?: string;
  spellCheck?: boolean;
  mono?: boolean;
  min?: number | string;
  max?: number | string;
  step?: number | string;
}

export interface TextAreaFieldProps extends CheckboxFieldProps {
  rows?: number;
  placeholder?: string;
  readOnly?: boolean;
  /** A multi-line secret, such as a private key: never stored. */
  secret?: boolean;
}

/** Several controls as one field (a checkbox list, radios) in a fieldset with a legend. */
export interface FieldGroupProps extends CheckboxFieldProps {
  children: (field: FieldBinding) => ReactNode;
}

export interface SelectFieldProps extends CheckboxFieldProps {
  options: readonly SelectOption[];
  create?: Creator<SelectOption>;
  onCreated?: (option: SelectOption) => void;
}

export interface SecretFieldProps extends CheckboxFieldProps {
  autoComplete?: string;
  placeholder?: string;
}

export interface PickerFieldProps extends CheckboxFieldProps {
  multiple?: boolean;
  by?: "id" | "email";
  placeholder?: string;
  create?: Creator<PersonRef>;
}

export interface FileFieldProps extends CheckboxFieldProps {
  accept?: string;
  multiple?: boolean;
}

export interface FormFieldProps extends CheckboxFieldProps {
  secret?: boolean;
  children: (field: FieldBinding) => ReactNode;
}

export interface FormActionsProps {
  submit: ReactNode;
  onCancel?: () => void;
  cancelLabel?: string;
  children?: ReactNode;
  className?: string;
}

export interface SubmitButtonProps {
  children?: ReactNode;
  form?: FormApi<never>;
  disabled?: boolean;
  className?: string;
}

export interface FormDialogProps<V extends FormValues = FormValues> {
  form: FormApi<V>;
  title: ReactNode;
  submit: ReactNode;
  onClose: () => void;
  open?: boolean;
  wide?: boolean;
  cancelLabel?: string;
  actions?: ReactNode;
  danger?: boolean;
  children?: ReactNode;
  className?: string;
}

/** The app's form engine and fields, as the host shares them (SDK 1.2). */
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
