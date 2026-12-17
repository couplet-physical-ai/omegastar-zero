// `<Form>` and its fields: every form in the app and in plugins renders through these.
// So each form keeps a draft, checks its rules on the page, shows the server's field errors inline,
// and keeps its values when a save fails.
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button, type ButtonProps, Checkbox, cx, Input, Select, type SelectOption, Textarea } from "../controls";
import { Icon } from "../Icon";
import { Dialog } from "../overlays";
import { PeoplePicker, type PeoplePickerProps } from "../people";
import type { Creator } from "./create";
import { type FormValues, humanize } from "./rules";
import { type FieldBinding, type FieldInfo, type FormApi, type UseFormOptions, useForm } from "./useForm";

// Fields reach the form through context, whatever its value type; `useForm` keeps the types at the call site.
type AnyForm = FormApi<FormValues>;

const FormContext = createContext<AnyForm | null>(null);

/** The form a field belongs to: the one passed in, else the enclosing `<Form>`. */
export function useFormContext(explicit?: FormApi<never> | AnyForm): AnyForm {
  const context = useContext(FormContext);
  const form = (explicit as AnyForm | undefined) ?? context;
  if (!form) throw new Error("A form field must sit inside <Form> or be given form={…}");
  return form;
}

/** Tells the form a field's label (for messages and the summary) and whether it holds a secret. */
function useRegister(form: AnyForm, name: string, info: FieldInfo) {
  const { register } = form;
  const { label, secret } = info;
  useEffect(() => {
    register(name, { label, secret });
  }, [register, name, label, secret]);
}

type Children<V extends FormValues> = ReactNode | ((form: FormApi<V>) => ReactNode);

interface ViewProps<V extends FormValues> {
  children?: Children<V>;
  className?: string;
  /** The list of field errors at the top: on long forms (five fields or more) by default, always, or never. */
  summary?: "auto" | "always" | "never";
  /** Say so when a draft filled the form (the default); a chat composer that refills itself every time may not. */
  restoredNote?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

export type FormProps<V extends FormValues, R = unknown> = ViewProps<V> & ({ form: FormApi<V> } | (UseFormOptions<V, R> & { form?: undefined }));

/**
 * A form. Pass `form` from `useForm`, or the options themselves:
 * `<Form formKey={formKey("tasks", "new")} initial={…} rules={…} onSubmit={…}>`.
 */
export function Form<V extends FormValues, R = unknown>(props: FormProps<V, R>) {
  if (props.form) return <FormView {...props} form={props.form} />;
  return <OwnForm {...(props as ViewProps<V> & UseFormOptions<V, R>)} />;
}

function OwnForm<V extends FormValues, R>({ children, className, summary, restoredNote, "aria-label": label, "aria-labelledby": labelledBy, ...options }: ViewProps<V> & UseFormOptions<V, R>) {
  const form = useForm<V, R>(options);
  return (
    <FormView form={form} className={className} summary={summary} restoredNote={restoredNote} aria-label={label} aria-labelledby={labelledBy}>
      {children}
    </FormView>
  );
}

function FormView<V extends FormValues>({ form, children, className, summary = "auto", restoredNote = true, ...aria }: ViewProps<V> & { form: FormApi<V> }) {
  return (
    <FormContext.Provider value={form as unknown as AnyForm}>
      <form {...form.formProps} className={cx("ui-form", className)} {...aria}>
        <FormStatus form={form as unknown as AnyForm} summary={summary} restoredNote={restoredNote} />
        {typeof children === "function" ? children(form) : children}
      </form>
    </FormContext.Provider>
  );
}

/** The top of a form: a restored draft with Discard, the failure that belongs to no field, and the error summary. */
export function FormStatus({ form, summary = "auto", restoredNote = true }: { form: AnyForm; summary?: "auto" | "always" | "never"; restoredNote?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const named = form.order.filter((name) => form.errors[name]);
  const extra = Object.keys(form.errors).filter((name) => !named.includes(name));
  const listed = [...named, ...extra];
  const long = form.order.length >= 5;
  const showSummary = listed.length > 0 && (summary === "always" || (summary === "auto" && long));
  const { message } = form;
  useEffect(() => {
    if (message) box.current?.scrollIntoView?.({ block: "nearest" });
  }, [message]);
  return (
    <>
      {form.restored && restoredNote ? (
        <p className="ui-form__restored" role="status">
          <span>Your unsaved entries are back.</span>
          <Button variant="ghost" size="sm" onClick={form.discard} disabled={form.submitting}>
            Discard
          </Button>
        </p>
      ) : null}
      {message || showSummary ? (
        <div ref={box} className="ui-form__alerts" role="alert">
          {message ? (
            <p className="ui-form__message">
              <Icon name="alert" size={14} />
              <span>{message}</span>
            </p>
          ) : null}
          {showSummary ? (
            <div className="ui-form__summary">
              <p className="ui-form__summary-title">{listed.length === 1 ? "One field needs a change" : `${listed.length} fields need a change`}</p>
              <ul>
                {listed.map((name) => (
                  <li key={name}>
                    <a
                      href={`#${form.id}-${name}`}
                      onClick={(event) => {
                        event.preventDefault();
                        document.getElementById(`${form.id}-${name}`)?.focus();
                      }}
                    >
                      {form.labels[name] ?? humanize(name)}: {form.errors[name]}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export interface FormFieldProps {
  name: string;
  /** Plain text where it can be: messages and the error summary use it. */
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  /** The form, when the field is not inside `<Form>`. */
  form?: FormApi<never> | AnyForm;
  /** The value is a secret: it never goes into the draft. */
  secret?: boolean;
  /** The control, given the field's id, value, change handler and aria wiring. */
  children: (field: FieldBinding) => ReactNode;
}

/** A labelled field with its hint and its error under the control; the control comes from `children`. */
export function FormField({ name, label, hint, className, form: explicit, secret, children }: FormFieldProps) {
  const form = useFormContext(explicit);
  useRegister(form, name, { label: typeof label === "string" ? label : undefined, secret });
  const field = form.field(name, { hint: hint !== undefined && hint !== null });
  return (
    <div className={cx("ui-field", className)}>
      <label className="ui-field__label" htmlFor={field.id}>
        {label}
        <FieldMark required={field.required} />
      </label>
      {children(field)}
      <FieldHelp field={field} hint={hint} />
    </div>
  );
}

/**
 * "Required" or "Optional" beside every label, read from the same rule that validates the field.
 * It stays out of the field's accessible name: a screen reader hears "required" from the control's own attribute.
 */
export function FieldMark({ required }: { required: boolean }) {
  return (
    <span className="ui-field__mark" aria-hidden="true">
      {required ? "Required" : "Optional"}
    </span>
  );
}

/** A field's hint and its error, with the ids its control names in `aria-describedby`. */
export function FieldHelp({ field, hint }: { field: FieldBinding; hint?: ReactNode }) {
  return (
    <>
      {hint !== undefined && hint !== null ? (
        <span className="ui-field__hint" id={`${field.id}-hint`}>
          {hint}
        </span>
      ) : null}
      {field.error ? (
        <span className="ui-field__error" id={`${field.id}-error`}>
          <Icon name="alert" size={13} />
          {field.error}
        </span>
      ) : null}
    </>
  );
}

/** A field's error alone, for a control drawn by hand: the message its `aria-describedby` names. */
export function FieldError({ field }: { field: FieldBinding }) {
  return <FieldHelp field={field} />;
}

/** The label of a hand-drawn control: its text and the Required or Optional mark its rule gives it. */
export function FieldLabel({ field, children, className }: { field: FieldBinding; children: ReactNode; className?: string }) {
  return (
    <label className={cx("ui-field__label", className)} htmlFor={field.id}>
      {children}
      <FieldMark required={field.required} />
    </label>
  );
}

/** The attributes a hand-drawn control takes from its field: required, invalid and the ids of its hint and error. */
export const fieldAria = (field: FieldBinding) => ({
  required: field.required,
  "aria-invalid": field.error ? (true as const) : undefined,
  "aria-describedby": field.describedBy,
  "aria-required": field.required ? (true as const) : undefined,
});

const aria = (field: FieldBinding) => ({
  required: field.required,
  "aria-invalid": field.error ? (true as const) : undefined,
  "aria-describedby": field.describedBy,
  "aria-required": field.required ? (true as const) : undefined,
});

const text = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");

interface CommonProps {
  name: string;
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  form?: FormApi<never> | AnyForm;
}

export interface TextFieldProps extends CommonProps {
  type?: "text" | "email" | "url" | "tel" | "number" | "search" | "date" | "datetime-local" | "time";
  autoComplete?: string;
  autoCapitalize?: string;
  spellCheck?: boolean;
  inputMode?: "text" | "email" | "url" | "tel" | "numeric" | "decimal" | "search";
  mono?: boolean;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  readOnly?: boolean;
}

/** A one-line text field. Its value is a string; numbers stay text until the form sends them. */
export function TextField({ type = "text", autoComplete, autoCapitalize, spellCheck, inputMode, mono, min, max, step, readOnly, placeholder, disabled, autoFocus, ...field }: TextFieldProps) {
  return (
    <FormField {...field}>
      {(bound) => (
        <Input
          id={bound.id}
          name={bound.name}
          type={type}
          value={text(bound.value)}
          onChange={(event) => bound.onChange(event.target.value)}
          onBlur={bound.onBlur}
          maxLength={bound.maxLength}
          autoComplete={autoComplete}
          autoCapitalize={autoCapitalize}
          spellCheck={spellCheck}
          inputMode={inputMode}
          mono={mono}
          min={min}
          max={max}
          step={step}
          readOnly={readOnly}
          placeholder={placeholder}
          disabled={disabled}
          autoFocus={autoFocus}
          {...aria(bound)}
        />
      )}
    </FormField>
  );
}

/** A date (`type="date"`, the default) or a date and time; the value is the input's ISO text. */
export function DateField({ withTime = false, ...props }: Omit<TextFieldProps, "type"> & { withTime?: boolean }) {
  return <TextField {...props} type={withTime ? "datetime-local" : "date"} mono />;
}

export interface SecretFieldProps extends CommonProps {
  /** `new-password` (the default) for a new secret, `current-password` to sign in, `one-time-code` for a code. */
  autoComplete?: string;
  inputMode?: "text" | "numeric";
}

/** A password, token, key or code: masked, and never written to the draft. */
export function SecretField({ autoComplete = "new-password", inputMode, placeholder, disabled, autoFocus, ...field }: SecretFieldProps) {
  return (
    <FormField {...field} secret>
      {(bound) => (
        <Input
          id={bound.id}
          name={bound.name}
          type="password"
          value={text(bound.value)}
          onChange={(event) => bound.onChange(event.target.value)}
          onBlur={bound.onBlur}
          maxLength={bound.maxLength}
          autoComplete={autoComplete}
          inputMode={inputMode}
          spellCheck={false}
          placeholder={placeholder}
          disabled={disabled}
          autoFocus={autoFocus}
          {...aria(bound)}
        />
      )}
    </FormField>
  );
}

export interface TextAreaFieldProps extends CommonProps {
  rows?: number;
  mono?: boolean;
  readOnly?: boolean;
  spellCheck?: boolean;
  /** A multi-line secret, such as a private key: never written to the draft. */
  secret?: boolean;
}

export function TextAreaField({ rows = 3, mono, readOnly, spellCheck, secret, placeholder, disabled, autoFocus, ...field }: TextAreaFieldProps) {
  return (
    <FormField {...field} secret={secret}>
      {(bound) => (
        <Textarea
          id={bound.id}
          name={bound.name}
          rows={rows}
          className={mono ? "ui-input--mono" : undefined}
          value={text(bound.value)}
          onChange={(event) => bound.onChange(event.target.value)}
          onBlur={bound.onBlur}
          maxLength={bound.maxLength}
          readOnly={readOnly}
          spellCheck={secret ? false : spellCheck}
          placeholder={placeholder}
          disabled={disabled}
          autoFocus={autoFocus}
          {...aria(bound)}
        />
      )}
    </FormField>
  );
}

export interface FieldGroupProps {
  name: string;
  /** The group's legend, plain text where it can be. */
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  form?: FormApi<never> | AnyForm;
  /**
   * The controls: a checkbox list, radios, a matrix.
   * Put `field.id` and the aria props on the first control, so the focus lands there when the group has an error.
   */
  children: (field: FieldBinding) => ReactNode;
}

/** A field made of several controls, in a fieldset whose legend says Required or Optional. */
export function FieldGroup({ name, label, hint, className, form: explicit, children }: FieldGroupProps) {
  const form = useFormContext(explicit);
  useRegister(form, name, { label: typeof label === "string" ? label : undefined });
  const field = form.field(name, { hint: hint !== undefined && hint !== null });
  return (
    <fieldset className={cx("ui-field", "ui-field--group", className)} aria-describedby={field.describedBy}>
      <legend className="ui-field__label">
        {label}
        <FieldMark required={field.required} />
      </legend>
      {children(field)}
      <FieldHelp field={field} hint={hint} />
    </fieldset>
  );
}

export interface SelectFieldProps extends Omit<CommonProps, "placeholder"> {
  options: readonly SelectOption[];
  /** Ends the list with "Add new …", which creates one in a small dialog and picks it. Shown to people who may create one. */
  create?: Creator<SelectOption>;
  /** Hears about an entity created from the list, to add it to the options the page keeps. */
  onCreated?: (option: SelectOption) => void;
}

/** A choice from a list. With `create`, the list ends with an entry that adds a new one. */
export function SelectField({ options, create, onCreated, disabled, autoFocus, ...field }: SelectFieldProps) {
  return (
    <FormField {...field}>
      {(bound) => (
        <Select
          id={bound.id}
          name={bound.name}
          value={text(bound.value)}
          options={options}
          create={create}
          onCreated={onCreated}
          onChange={(value) => bound.onChange(value)}
          onBlur={bound.onBlur}
          disabled={disabled}
          autoFocus={autoFocus}
          {...aria(bound)}
        />
      )}
    </FormField>
  );
}

export interface CheckboxFieldProps extends Omit<CommonProps, "placeholder"> {}

/** A checkbox with its label beside it; the value is a boolean. */
export function CheckboxField({ name, label, hint, className, disabled, autoFocus, form: explicit }: CheckboxFieldProps) {
  const form = useFormContext(explicit);
  useRegister(form, name, { label: typeof label === "string" ? label : undefined });
  const field = form.field(name, { hint: hint !== undefined && hint !== null });
  return (
    <div className={cx("ui-field", "ui-field--check", className)}>
      <Checkbox
        id={field.id}
        name={field.name}
        label={
          <>
            {label}
            <FieldMark required={field.required} />
          </>
        }
        checked={field.value === true}
        onChange={(checked) => field.onChange(checked)}
        disabled={disabled}
        autoFocus={autoFocus}
        {...aria(field)}
      />
      <FieldHelp field={field} hint={hint} />
    </div>
  );
}

export interface PickerFieldProps extends Omit<CommonProps, "placeholder">, Pick<PeoplePickerProps, "by" | "kinds" | "exclude" | "emptyLabel" | "source" | "principalSource" | "note" | "create"> {
  /** Several people as a list of keys (the default), or one person as a single key, `""` for nobody. */
  multiple?: boolean;
  placeholder?: string;
}

/** People (or principals with `kinds`) chosen with the app's `PeoplePicker`. */
export function PickerField({ multiple = true, placeholder, disabled, autoFocus, by, kinds, exclude, emptyLabel, source, principalSource, note, create, ...field }: PickerFieldProps) {
  const plain = typeof field.label === "string" ? field.label : field.name;
  return (
    <FormField {...field}>
      {(bound) => {
        const value = Array.isArray(bound.value) ? (bound.value as string[]) : typeof bound.value === "string" && bound.value ? [bound.value] : [];
        return (
          <PeoplePicker
            id={bound.id}
            label={plain}
            value={value}
            multiple={multiple}
            onChange={(next) => bound.onChange(multiple ? next : (next[0] ?? ""))}
            placeholder={placeholder}
            disabled={disabled}
            autoFocus={autoFocus}
            by={by}
            kinds={kinds}
            exclude={exclude}
            emptyLabel={emptyLabel}
            source={source}
            principalSource={principalSource}
            note={note}
            create={create}
            invalid={Boolean(bound.error)}
            describedBy={bound.describedBy}
            required={bound.required}
          />
        );
      }}
    </FormField>
  );
}

export interface FileFieldProps extends Omit<CommonProps, "placeholder" | "autoFocus"> {
  accept?: string;
  multiple?: boolean;
}

/** A file to send. A draft keeps only the file's name, so after a reload the field asks for the same file again. */
export function FileField({ accept, multiple = false, disabled, ...field }: FileFieldProps) {
  const form = useFormContext(field.form);
  const before = form.fileHints[field.name];
  const chosen = form.values[field.name];
  const hint = before && !chosen ? `You had chosen ${before}. Choose it again.` : field.hint;
  return (
    <FormField {...field} hint={hint}>
      {(bound) => (
        <input
          id={bound.id}
          name={bound.name}
          type="file"
          className="ui-file"
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            bound.onChange(multiple ? files : (files[0] ?? null));
          }}
          onBlur={bound.onBlur}
          {...aria(bound)}
        />
      )}
    </FormField>
  );
}

export interface SubmitButtonProps extends Omit<ButtonProps, "type" | "form"> {
  form?: FormApi<never> | AnyForm;
}

/** The form's submit button; it may sit outside the `<form>`, as in a dialog's footer. */
export function SubmitButton({ form: explicit, variant = "primary", children, busy, ...rest }: SubmitButtonProps) {
  const form = useFormContext(explicit);
  return (
    <Button type="submit" form={form.id} variant={variant} busy={busy || form.submitting} {...rest}>
      {children}
    </Button>
  );
}

export interface FormActionsProps {
  /** The submit button's words. */
  submit: ReactNode;
  /** Shows Cancel, which forgets the draft first. */
  onCancel?: () => void;
  cancelLabel?: string;
  /** More buttons, before Cancel. */
  children?: ReactNode;
  className?: string;
  form?: FormApi<never> | AnyForm;
}

/** The row of buttons at the end of a form: extra actions, Cancel (which discards the draft), then submit. */
export function FormActions({ submit, onCancel, cancelLabel = "Cancel", children, className, form: explicit }: FormActionsProps) {
  const form = useFormContext(explicit);
  return (
    <div className={cx("ui-form__actions", className)}>
      {children}
      {onCancel ? (
        <Button
          onClick={() => {
            form.discard();
            onCancel();
          }}
          disabled={form.submitting}
        >
          {cancelLabel}
        </Button>
      ) : null}
      <SubmitButton form={form}>{submit}</SubmitButton>
    </div>
  );
}

export interface FormDialogProps<V extends FormValues> extends ViewProps<V> {
  /** The submit button removes or deletes something: drawn as a danger button, in an `alertdialog`. */
  danger?: boolean;
  /**
   * A typed confirmation: the dialog asks for `text` (a space key, a name) and keeps submit disabled until it is typed.
   * `also` lists other words that confirm too, such as a person's email; they match without regard to case.
   * What is typed is never kept in the draft.
   */
  confirm?: { text: string; also?: string[]; label?: ReactNode };
  /** Words under the title, such as what deleting takes with it; the dialog's description for screen readers. */
  description?: ReactNode;
  form: FormApi<V>;
  title: ReactNode;
  /** The submit button's words. */
  submit: ReactNode;
  /** Escape, the close button or a click outside: the draft stays for next time. Cancel discards it first. */
  onClose: () => void;
  open?: boolean;
  wide?: boolean;
  cancelLabel?: string;
  /** More footer buttons, before Cancel. */
  actions?: ReactNode;
}

/** A form in a dialog, with Cancel and submit in the footer. Closing it any other way keeps the draft. */
export function FormDialog<V extends FormValues>({ form, title, submit, onClose, open = true, wide, cancelLabel = "Cancel", actions, danger, confirm, description, children, className, summary }: FormDialogProps<V>) {
  const formElement = form.formProps.ref;
  const confirmId = useId();
  const confirmRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const confirmed = !confirm || typed.trim() === confirm.text || (confirm.also ?? []).some((word) => word.toLowerCase() === typed.trim().toLowerCase());
  // showModal moves the focus to the dialog's first control, its Close button; a form starts at its first field.
  useEffect(() => {
    if (!open) return;
    (firstField(formElement.current) ?? confirmRef.current)?.focus();
  }, [open, formElement]);
  const close = () => {
    if (form.submitting) return;
    setTyped("");
    onClose();
  };
  const footer = (
    <>
      {actions}
      <Button
        onClick={() => {
          form.discard();
          setTyped("");
          onClose();
        }}
        disabled={form.submitting}
      >
        {cancelLabel}
      </Button>
      <SubmitButton form={form as unknown as AnyForm} variant={danger ? "danger" : "primary"} disabled={!confirmed}>
        {submit}
      </SubmitButton>
    </>
  );
  return (
    <Dialog open={open} title={title} onClose={close} wide={wide} footer={footer} role={danger ? "alertdialog" : "dialog"} description={description}>
      <Form form={form} className={className} summary={summary}>
        {children}
      </Form>
      {confirm ? (
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={confirmId}>
              {confirm.label ?? (
                <>
                  Type <code>{confirm.text}</code> to confirm
                </>
              )}
              <FieldMark required />
            </label>
            <input
              ref={confirmRef}
              className="ui-input"
              id={confirmId}
              name="confirm"
              value={typed}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              required
              aria-required
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                // Outside the form, so the typed key is never part of it; Enter submits only once it matches.
                if (event.key !== "Enter") return;
                event.preventDefault();
                if (confirmed) formElement.current?.requestSubmit();
              }}
            />
          </div>
        ) : null}
    </Dialog>
  );
}

/** Controls that take focus but are not fields to fill in. */
const NOT_FIELDS = "[type=hidden], [type=button], [type=submit], [type=reset], [type=image]";

/**
 * The first field a person can type in: enabled, editable and shown.
 * A file input drawn as a button, a field in a closed section, or one hidden with `hidden` or `display: none`,
 * is skipped.
 */
export function firstField(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;
  const candidates = root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select");
  for (const element of candidates) {
    if (element.matches(NOT_FIELDS) || element.disabled || ("readOnly" in element && element.readOnly)) continue;
    if (element.tabIndex < 0 || !shown(element, root)) continue;
    return element;
  }
  return null;
}

function shown(element: HTMLElement, root: HTMLElement): boolean {
  if (element.closest("[hidden], [inert], [aria-hidden=true]")) return false;
  const view = element.ownerDocument.defaultView;
  for (let node: HTMLElement | null = element; node && node !== root.parentElement; node = node.parentElement) {
    const style = view?.getComputedStyle(node);
    if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) return false;
    if (node instanceof HTMLDetailsElement && !node.open && !node.querySelector(":scope > summary")?.contains(element)) return false;
  }
  return true;
}
