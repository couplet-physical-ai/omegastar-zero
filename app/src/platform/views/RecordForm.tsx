import { type FormEvent, useState } from "react";

import { ApiError } from "../../api/client";
import { PersonInput } from "../../shared/people";
import { Button, Checkbox, Field, Input, Select, Textarea } from "../../ui";
import { type FormField, type FormMode, type RawValues, formFields, initialValues, parseForm } from "../fields";
import type { Collection } from "../types";

export interface RecordFormProps {
  collection: Collection;
  /** The record being edited; null creates one. */
  record: Record<string, unknown> | null;
  /** Only these fields, in this order. */
  fields?: readonly string[];
  submitLabel?: string;
  onSubmit: (values: Record<string, unknown>, mode: FormMode) => Promise<unknown>;
  onCancel?: () => void;
}

function Control({ field, value, onChange, id }: { field: FormField; value: RawValues[string]; onChange: (v: string | boolean) => void; id: string }) {
  const text = typeof value === "string" ? value : "";
  switch (field.input) {
    case "checkbox":
      return <Checkbox id={id} label={field.label} checked={value === true} onChange={onChange} />;
    case "textarea":
      return <Textarea id={id} rows={3} value={text} maxLength={field.maxLength} onChange={(e) => onChange(e.target.value)} />;
    case "json":
      return <Textarea id={id} rows={4} className="pf-mono" value={text} spellCheck={false} onChange={(e) => onChange(e.target.value)} />;
    case "select":
      return (
        <Select
          id={id}
          value={text}
          onChange={onChange}
          options={[...(field.required ? [] : [{ value: "", label: "—" }]), ...(field.options ?? []).map((o) => ({ value: o, label: o }))]}
        />
      );
    default: {
      if (field.refTo === "person") return <PersonInput id={id} value={text} label={field.label} onChange={onChange} />;
      const type = field.input === "datetime" ? "datetime-local" : field.input;
      return (
        <Input
          id={id}
          type={type}
          value={text}
          step={field.step}
          min={field.min}
          max={field.max}
          maxLength={field.maxLength}
          mono={field.refTo !== undefined}
          placeholder={field.refTo !== undefined ? "id" : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    }
  }
}

/** A create/edit form generated from a collection's field schemas. */
export function RecordForm({ collection, record, fields, submitLabel, onSubmit, onCancel }: RecordFormProps) {
  const mode: FormMode = record ? "edit" : "create";
  const [values, setValues] = useState<RawValues>(() => initialValues(collection, record));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseForm(collection, values, mode, fields);
    setErrors(parsed.errors);
    if (Object.keys(parsed.errors).length > 0) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit(parsed.values, mode);
      if (mode === "create") setValues(initialValues(collection, null));
    } catch (e) {
      setFailure(e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="pf-form" onSubmit={submit} noValidate>
      {formFields(collection, fields).map((field) =>
        field.input === "checkbox" ? (
          <div className="ui-field" key={field.name}>
            <Control field={field} id={`f-${field.name}`} value={values[field.name] ?? false} onChange={(v) => setValues({ ...values, [field.name]: v })} />
          </div>
        ) : (
          <Field key={field.name} label={field.required ? `${field.label} *` : field.label} hint={field.help} error={errors[field.name]}>
            {(id) => <Control field={field} id={id} value={values[field.name] ?? ""} onChange={(v) => setValues({ ...values, [field.name]: v })} />}
          </Field>
        ),
      )}
      {failure ? (
        <p className="pf-error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="pf-form__actions">
        {onCancel ? (
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" variant="primary" busy={busy}>
          {submitLabel ?? (mode === "edit" ? "Save" : "Create")}
        </Button>
      </div>
    </form>
  );
}
