import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
  useRef,
  useState,
} from "react";

import { Icon, type IconName } from "./Icon";
import { Spinner } from "./feedback";
import { type Creator, useCreateEntry } from "./form/create";
import { FieldMark } from "./form/mark";

export const cx = (...names: Array<string | false | null | undefined>): string =>
  names.filter(Boolean).join(" ");

type Variant = "default" | "primary" | "ghost" | "danger";
type Size = "md" | "sm";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: IconName;
  busy?: boolean;
}

export function Button({
  variant = "default",
  size = "md",
  icon,
  busy = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        "ui-btn",
        variant !== "default" && `ui-btn--${variant}`,
        size === "sm" && "ui-btn--sm",
        className,
      )}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <Spinner size={12} /> : icon ? <Icon name={icon} size={size === "sm" ? 14 : 16} /> : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: IconName;
  /** Accessible name; also the tooltip. */
  label: string;
  variant?: Variant;
  size?: Size;
}

export function IconButton({ icon, label, variant = "ghost", size = "md", className, type = "button", ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      className={cx("ui-btn", "ui-btn--icon", `ui-btn--${variant}`, size === "sm" && "ui-btn--sm", className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Icon name={icon} size={size === "sm" ? 14 : 16} />
    </button>
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  mono?: boolean;
}

export function Input({ className, mono = false, ...rest }: InputProps) {
  return <input className={cx("ui-input", mono && "ui-input--mono", className)} {...rest} />;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cx("ui-textarea", className)} {...rest} />;
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "onChange"> {
  options: readonly SelectOption[];
  onChange?: (value: string) => void;
  /** Ends the list with "Add new …" for people who may create one: a small dialog creates it, then it is chosen. */
  create?: Creator<SelectOption>;
  /** Hears about an entity created from the list, so the page can keep it in its own options. */
  onCreated?: (option: SelectOption) => void;
}

/** The value of the "Add new …" entry; no real option uses it. */
const CREATE_VALUE = "\u0000create";

export function Select({ options, onChange, className, create, onCreated, ...rest }: SelectProps) {
  const [added, setAdded] = useState<SelectOption[]>([]);
  const last = useRef<string>(String(rest.value ?? rest.defaultValue ?? options[0]?.value ?? ""));
  const entry = useCreateEntry(create, (option: SelectOption) => {
    setAdded((was) => [...was.filter((other) => other.value !== option.value), option]);
    last.current = option.value;
    onCreated?.(option);
    onChange?.(option.value);
  });
  const shown = [...options, ...added.filter((extra) => !options.some((option) => option.value === extra.value))];
  return (
    <>
      <select
        className={cx("ui-select", className)}
        onChange={(event) => {
          const value = event.target.value;
          if (value === CREATE_VALUE) {
            event.target.value = String(rest.value ?? last.current);
            entry.start();
            return;
          }
          last.current = value;
          onChange?.(value);
        }}
        {...rest}
      >
        {shown.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
        {entry.allowed ? <option value={CREATE_VALUE}>{entry.label}</option> : null}
      </select>
      {entry.dialog}
    </>
  );
}

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "onChange"> {
  label: ReactNode;
  onChange?: (checked: boolean) => void;
}

export function Checkbox({ label, onChange, className, ...rest }: CheckboxProps) {
  return (
    <label className={cx("ui-check", className)}>
      <input type="checkbox" onChange={(event) => onChange?.(event.target.checked)} {...rest} />
      <span>{label}</span>
    </label>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name when no visible label points at the switch. */
  label: string;
  disabled?: boolean;
  id?: string;
}

export function Switch({ checked, onChange, label, disabled, id }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      className="ui-switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /**
   * A form field says Required or Optional beside its label, as the shared form's fields do.
   * Leave it out on a filter or a tool, which says neither. Put `required` on a required control too.
   */
  required?: boolean;
  /** The control, wrapped by the label; or a render function given the id to put on the control. */
  children: ReactNode | ((id: string) => ReactNode);
}

export function Field({ label, hint, error, required, children }: FieldProps) {
  const id = useId();
  const mark = required === undefined ? null : <FieldMark required={required} />;
  return (
    <div className="ui-field">
      {typeof children === "function" ? (
        <>
          <label className="ui-field__label" htmlFor={id}>
            {label}
            {mark}
          </label>
          {children(id)}
        </>
      ) : (
        <label className="ui-field">
          <span className="ui-field__label">
            {label}
            {mark}
          </span>
          {children}
        </label>
      )}
      {error ? (
        <span className="ui-field__error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="ui-field__hint">{hint}</span>
      ) : null}
    </div>
  );
}

export interface SearchFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value" | "type"> {
  value: string;
  onChange: (value: string) => void;
  /** Accessible name, defaults to the placeholder. */
  label?: string;
  shortcut?: string;
}

export function SearchField({ value, onChange, label, shortcut, placeholder = "Search", className, ...rest }: SearchFieldProps) {
  return (
    <div className={cx("ui-search", className)}>
      <Icon name="search" size={14} />
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value) {
            event.stopPropagation();
            onChange("");
          }
        }}
        {...rest}
      />
      {value ? (
        <IconButton icon="close" label="Clear search" size="sm" onClick={() => onChange("")} />
      ) : shortcut ? (
        <kbd className="ui-kbd">{shortcut}</kbd>
      ) : null}
    </div>
  );
}
