// The one form engine of the app and its plugins:
// values, a sessionStorage draft, client rules, server errors on their fields, and the submit state.
// `<Form>` and the field components in `Form.tsx` render on top of it.
import { type ChangeEvent, type FormEvent, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { clearDraft, readDraft, restoreDraft, writeDraft } from "./draft";
import { type FormFailure, formFailure } from "./errors";
import { checkField, type FieldErrors, type FieldRule, type FormRules, type FormValues, isEmpty, isRequired, validate } from "./rules";

export type FieldName<V> = keyof V & string;

export interface UseFormOptions<V extends FormValues, R = unknown> {
  /**
   * Where the draft lives: module, form and record id, as `formKey("people", "edit", id)` makes it.
   * A form that passes null keeps no draft.
   */
  formKey: string | null;
  /** The values the form starts from; a draft is laid over them. Read when the form mounts and when `formKey` changes. */
  initial: V;
  rules?: FormRules<V>;
  /** Fields never written to storage, besides `SecretField`s, password inputs and names that read as secrets (`isSecretName`). */
  secret?: readonly FieldName<V>[];
  /** Sends the values. A thrown error shows on the form, `error.fields` on their fields, and the values stay. */
  onSubmit: (values: V) => Promise<R> | R;
  /** Runs after a successful submit, once the draft is gone. */
  onSuccess?: (result: R, values: V) => void;
  /** Request body field to form field, where the names differ (`department_id` to `departmentId`). */
  serverFields?: Readonly<Record<string, string>>;
  /** Error code to the form field it is about, for answers that name no field (`already_exists` to `email`). */
  serverCodes?: Readonly<Record<string, string>>;
  /** After a successful submit: keep the values (the default) or go back to `initial`, as a create form that stays open does. */
  afterSuccess?: "keep" | "reset";
  /**
   * Follow `initial` while nothing was typed: an inline editor of a record that live updates change. Once the person
   * edits, their values win until they save or discard.
   */
  followInitial?: boolean;
}

/** One field, in values: for controls that take a value and hand one back, such as `Select` or `PeoplePicker`. */
export interface FieldBinding<T = unknown> {
  id: string;
  name: string;
  value: T;
  onChange: (value: T) => void;
  onBlur: () => void;
  error: string | undefined;
  required: boolean;
  /** From the field's rule, for the control's own `maxLength`. */
  maxLength: number | undefined;
  /** The ids of the hint and the error, for `aria-describedby`. */
  describedBy: string | undefined;
}

/** One field as props for a native `input`, `textarea` or `select`. */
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
  /** The field shows a hint, whose id goes in `aria-describedby`. */
  hint?: boolean;
}

/** What a field component tells its form when it mounts. */
export interface FieldInfo {
  /** What messages and the error summary call the field. */
  label?: string;
  /** Keep the value out of storage. */
  secret?: boolean;
}

export interface FormApi<V extends FormValues = FormValues> {
  /** The `<form>` element's id, for a submit button outside it (`form={form.id}`). */
  id: string;
  formKey: string | null;
  values: V;
  errors: Readonly<Partial<Record<FieldName<V>, string>>>;
  /** A failure that belongs to no field, shown above the form. */
  message: string | null;
  submitting: boolean;
  /** A draft filled the form when it opened. */
  restored: boolean;
  dirty: boolean;
  /** File fields from the draft: the name of the file chosen before, which must be chosen again. */
  fileHints: Readonly<Record<string, string>>;
  set<K extends FieldName<V>>(name: K, value: V[K]): void;
  /** Changes several values at once; given a function, it gets the latest values, so two calls in one event both land. */
  patch(values: Partial<V> | ((values: V) => Partial<V>)): void;
  field<K extends FieldName<V>>(name: K, options?: FieldOptions): FieldBinding<V[K]>;
  input(name: FieldName<V>, options?: FieldOptions): InputProps;
  /** Tells the form a field's label and whether it is secret; field components call it as they mount. */
  register(name: string, info: FieldInfo): void;
  /** Runs the rules; shows and focuses the first problem. True when the values pass. */
  check(): boolean;
  /** Checks, then sends. True when the submit went through. */
  submit(event?: FormEvent): Promise<boolean>;
  /** Shows `error` on the form as a failed submit would, for actions outside the submit button. */
  fail(error: unknown): FormFailure;
  setError(name: FieldName<V>, message: string | null): void;
  /** Cancel or Discard: forget the draft and go back to where the form started. */
  discard(): void;
  /** A new starting point, as after loading a newer record; forgets the draft. */
  reset(values?: V): void;
  /** Field names in the order their components mounted, for the error summary. */
  order: readonly string[];
  /** What the error summary calls each field. */
  labels: Readonly<Record<string, string>>;
  formProps: { id: string; ref: RefObject<HTMLFormElement | null>; noValidate: true; onSubmit: (event: FormEvent) => void };
}

interface State<V> {
  key: string | null;
  baseline: V;
  values: V;
  errors: FieldErrors;
  message: string | null;
  restored: boolean;
  files: Record<string, string>;
  /** The values changed by hand since the form started, so the draft is worth keeping. */
  edited: boolean;
  /** Fields whose error came from the server: it stays until that field changes. */
  fromServer: string[];
  /** Bumped to move the focus to the first field with an error. */
  focus: number;
}

interface Registry {
  order: string[];
  labels: Record<string, string>;
  secret: string[];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function start<V extends FormValues>(key: string | null, initial: V): State<V> {
  const draft = key ? readDraft(key) : null;
  const values = restoreDraft(initial, draft);
  const files = draft?.files ?? {};
  return {
    key,
    baseline: initial,
    values,
    errors: {},
    message: null,
    restored: draft !== null && (!same(values, initial) || Object.keys(files).length > 0),
    files,
    edited: false,
    fromServer: [],
    focus: 0,
  };
}

const without = (errors: FieldErrors, name: string): FieldErrors => {
  if (!(name in errors)) return errors;
  const { [name]: _gone, ...rest } = errors;
  return rest;
};

const ruleOf = <V extends FormValues>(rules: FormRules<V> | undefined, name: string): FieldRule<V> | undefined =>
  (rules as Record<string, FieldRule<V> | undefined> | undefined)?.[name];

/**
 * Fields that show an error are checked again whenever a value changes, so a message goes once the value is right,
 * also when the fix is in another field. A changed field's server error goes; other server errors stay.
 */
function recheck<V extends FormValues>(was: State<V>, changed: readonly string[], values: V, rules: FormRules<V> | undefined, labels: Readonly<Record<string, string>>): FieldErrors {
  let next = was.errors;
  for (const name of Object.keys(was.errors)) {
    if (!changed.includes(name) && was.fromServer.includes(name)) continue;
    const message = checkField(name, values[name], ruleOf(rules, name), values, labels[name]);
    if (!message) next = without(next, name);
    else if (message !== next[name]) next = { ...next, [name]: message };
  }
  return next;
}

/** The names of the form's password inputs: never stored, whatever else the form says. */
const passwordInputs = (form: HTMLFormElement | null): string[] =>
  form ? [...form.querySelectorAll<HTMLInputElement>('input[type="password"]')].map((input) => input.name).filter(Boolean) : [];

/** The state and actions of one form. Render it with `<Form form={…}>`, or bind native controls with `input()`. */
export function useForm<V extends FormValues, R = unknown>(options: UseFormOptions<V, R>): FormApi<V> {
  const id = `form${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [state, setState] = useState<State<V>>(() => start(options.formKey, options.initial));
  const [registry, setRegistry] = useState<Registry>({ order: [], labels: {}, secret: [] });
  const [submitting, setSubmitting] = useState(false);
  const ref = useRef<HTMLFormElement | null>(null);
  const busy = useRef(false);
  const latest = useRef({ options, state, registry });
  useLayoutEffect(() => {
    latest.current = { options, state, registry };
  });

  const { formKey } = options;
  useEffect(() => {
    if (state.key === formKey) return;
    setState(start(formKey, latest.current.options.initial));
  }, [formKey, state.key]);

  const follow = options.followInitial === true;
  const initialText = follow ? JSON.stringify(options.initial) : "";
  useEffect(() => {
    if (!initialText) return;
    setState((was) => {
      const next = latest.current.options.initial;
      if (was.edited || same(next, was.baseline)) return was;
      return { ...was, baseline: next, values: next, restored: false };
    });
  }, [initialText]);

  const secretList = [...(options.secret ?? []), ...registry.secret].join("\n");
  useEffect(() => {
    if (!state.edited || !state.key) return;
    if (same(state.values, state.baseline)) {
      clearDraft(state.key);
      return;
    }
    const secret = new Set([...secretList.split("\n").filter(Boolean), ...passwordInputs(ref.current)]);
    writeDraft(state.key, state.values, secret);
  }, [state.key, state.values, state.baseline, state.edited, secretList]);

  useEffect(() => {
    if (!state.focus) return;
    ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [state.focus]);

  const patch = useCallback((change: Partial<V> | ((values: V) => Partial<V>)) => {
    const { options: now, registry: known } = latest.current;
    setState((was) => {
      const partial = typeof change === "function" ? change(was.values) : change;
      const values = { ...was.values, ...partial };
      const changed = Object.keys(partial);
      const fromServer = was.fromServer.filter((name) => !changed.includes(name));
      return { ...was, values, errors: recheck(was, changed, values, now.rules, known.labels), fromServer, edited: true };
    });
  }, []);

  const set = useCallback(<K extends FieldName<V>>(name: K, value: V[K]) => patch({ [name]: value } as unknown as Partial<V>), [patch]);

  const register = useCallback((name: string, info: FieldInfo) => {
    setRegistry((was) => {
      const label = info.label && was.labels[name] !== info.label ? info.label : undefined;
      const secret = info.secret && !was.secret.includes(name);
      const order = was.order.includes(name) ? null : [...was.order, name];
      if (!label && !secret && !order) return was;
      return {
        order: order ?? was.order,
        labels: label ? { ...was.labels, [name]: label } : was.labels,
        secret: secret ? [...was.secret, name] : was.secret,
      };
    });
  }, []);

  const blur = (name: string) => {
    const { options: now, registry: known } = latest.current;
    setState((was) => {
      const value = was.values[name];
      if (isEmpty(value)) return was;
      const message = checkField(name, value, ruleOf(now.rules, name), was.values, known.labels[name]);
      if (!message || was.errors[name] === message) return was;
      return { ...was, errors: { ...was.errors, [name]: message } };
    });
  };

  const fail = (error: unknown): FormFailure => {
    const { options: now, state: was, registry: known } = latest.current;
    const names = new Set([...Object.keys(was.values), ...known.order]);
    const failure = formFailure(error, names, { fields: now.serverFields, codes: now.serverCodes });
    const focus = Object.keys(failure.fields).length > 0;
    setState((before) => ({ ...before, errors: failure.fields, fromServer: Object.keys(failure.fields), message: failure.message, focus: focus ? before.focus + 1 : before.focus }));
    return failure;
  };

  const check = (): boolean => {
    const { options: now, state: was, registry: known } = latest.current;
    const errors = validate(was.values, now.rules, known.labels);
    const ok = Object.keys(errors).length === 0;
    setState((before) => ({ ...before, errors, fromServer: [], message: null, focus: ok ? before.focus : before.focus + 1 }));
    return ok;
  };

  const submit = async (event?: FormEvent): Promise<boolean> => {
    event?.preventDefault();
    event?.stopPropagation();
    if (busy.current || !check()) return false;
    const { options: now, state: was } = latest.current;
    const values = was.values;
    busy.current = true;
    setSubmitting(true);
    try {
      const result = await now.onSubmit(values);
      if (was.key) clearDraft(was.key);
      setState((before) => {
        const reset = now.afterSuccess === "reset";
        return {
          ...before,
          baseline: reset ? before.baseline : values,
          values: reset ? before.baseline : before.values,
          errors: {},
          message: null,
          restored: false,
          files: {},
          edited: !reset && !same(before.values, values),
        };
      });
      now.onSuccess?.(result, values);
      return true;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  const back = (values?: V) => {
    const key = latest.current.state.key;
    if (key) clearDraft(key);
    setState((was) => {
      const baseline = values ?? was.baseline;
      return { ...was, baseline, values: baseline, errors: {}, message: null, restored: false, files: {}, edited: false };
    });
  };

  const describedBy = (fieldId: string, name: string, hint?: boolean) =>
    [hint ? `${fieldId}-hint` : null, state.errors[name] ? `${fieldId}-error` : null].filter(Boolean).join(" ") || undefined;

  const field = <K extends FieldName<V>>(name: K, extra?: FieldOptions): FieldBinding<V[K]> => {
    const fieldId = `${id}-${name}`;
    const own = ruleOf(options.rules, name);
    return {
      id: fieldId,
      name,
      value: state.values[name],
      onChange: (value) => set(name, value),
      onBlur: () => blur(name),
      error: state.errors[name],
      required: isRequired(own, state.values),
      maxLength: own?.maxLength,
      describedBy: describedBy(fieldId, name, extra?.hint),
    };
  };

  const input = (name: FieldName<V>, extra?: FieldOptions): InputProps => {
    const bound = field(name, extra);
    return {
      id: bound.id,
      name,
      value: typeof bound.value === "string" || typeof bound.value === "number" ? String(bound.value) : "",
      onChange: (event) => set(name, event.target.value as V[typeof name]),
      onBlur: bound.onBlur,
      maxLength: bound.maxLength,
      required: bound.required,
      "aria-invalid": bound.error ? true : undefined,
      "aria-describedby": bound.describedBy,
      "aria-required": bound.required ? true : undefined,
    };
  };

  const labels: Record<string, string> = { ...registry.labels };
  for (const [name, rule] of Object.entries(options.rules ?? {}) as Array<[string, FieldRule<V> | undefined]>) {
    if (rule?.label && !labels[name]) labels[name] = rule.label;
  }

  return {
    id,
    formKey: state.key,
    values: state.values,
    errors: state.errors as FormApi<V>["errors"],
    message: state.message,
    submitting,
    restored: state.restored,
    dirty: !same(state.values, state.baseline),
    fileHints: state.files,
    set,
    patch,
    field,
    input,
    register,
    check,
    submit,
    fail,
    setError: (name, message) =>
      setState((was) => ({
        ...was,
        errors: message ? { ...was.errors, [name]: message } : without(was.errors, name),
        fromServer: message ? [...was.fromServer, name] : was.fromServer.filter((other) => other !== name),
      })),
    discard: () => back(),
    reset: (values) => back(values),
    order: registry.order,
    labels,
    formProps: { id, ref, noValidate: true, onSubmit: (event) => void submit(event) },
  };
}
