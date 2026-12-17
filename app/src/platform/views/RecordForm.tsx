import { useCallback } from "react";

import { ApiError } from "../../api/client";
import { personCreator } from "../../modules/people/creators";
import {
  Button,
  CheckboxField,
  type CreateFormProps,
  type Creator,
  Dialog,
  Form,
  FormActions,
  FormDialog,
  type FormApi,
  formKey,
  PickerField,
  SelectField,
  type SelectOption,
  Spinner,
  TextAreaField,
  TextField,
  useForm,
  useFormContext,
} from "../../ui";
import { createRecord, listRecords } from "../api";
import { type FormField as SchemaField, type FormMode, type RawValues, formFields, initialValues, parseForm } from "../fields";
import { MAX_LIMIT } from "../query";
import { recordFailure, recordRules } from "../recordRules";
import { loadSpec, useApiSpec } from "../specs";
import type { ApiRecord, Collection } from "../types";
import { useAsync } from "../useAsync";

export interface RecordFormProps {
  /** The config API the record belongs to; it keys the draft. */
  slug: string;
  collection: Collection;
  /** The record being edited; null creates one. */
  record: Record<string, unknown> | null;
  /** Only these fields, in this order. */
  fields?: readonly string[];
  submitLabel?: string;
  onSubmit: (values: Record<string, unknown>, mode: FormMode) => Promise<unknown>;
  onCancel?: () => void;
}

interface RecordFormOptions<R> {
  slug: string;
  collection: Collection;
  record: Record<string, unknown> | null;
  fields?: readonly string[];
  /** A new record's title field starts with this text, as typed in a list's search box. */
  initialText?: string;
  /** The draft's form name, `new`/the record id by default. */
  draft?: string;
  onSubmit: (values: Record<string, unknown>, mode: FormMode) => Promise<R>;
  onSuccess?: (result: R) => void;
}

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(" — ") : String(e));

/** The text a record goes by in a list: its title field, else its id. */
export function recordLabel(collection: Collection, record: Record<string, unknown>): string {
  const title = collection.title_field ? record[collection.title_field] : undefined;
  if (typeof title === "string" && title.trim()) return title;
  if (typeof title === "number") return String(title);
  return typeof record.id === "string" ? record.id : "";
}

function startValues(collection: Collection, record: Record<string, unknown> | null, initialText?: string): RawValues {
  const values = initialValues(collection, record);
  const title = collection.title_field;
  const kind = title ? collection.fields[title]?.type : undefined;
  if (initialText && title && (kind === "string" || kind === "text")) values[title] = initialText;
  return values;
}

/** One record form's state: rules from the schema, a draft per API and record, and typed values on submit. */
export function useRecordForm<R>({ slug, collection, record, fields, initialText, draft, onSubmit, onSuccess }: RecordFormOptions<R>): FormApi<RawValues> {
  const mode: FormMode = record ? "edit" : "create";
  const id = record && typeof record.id === "string" ? record.id : null;
  return useForm<RawValues, R>({
    formKey: formKey("platform", slug, draft ?? id ?? "new"),
    initial: startValues(collection, record, initialText),
    rules: recordRules(collection, fields),
    afterSuccess: mode === "create" ? "reset" : "keep",
    onSubmit: async (raw) => {
      const parsed = parseForm(collection, raw, mode, fields);
      if (Object.keys(parsed.errors).length > 0) throw new ApiError(400, "invalid_input", "Some fields need a change.", "", parsed.errors);
      try {
        return await onSubmit(parsed.values, mode);
      } catch (error) {
        throw recordFailure(error, collection);
      }
    },
    onSuccess,
  });
}

function NewRecordForm({ slug, collection, initialText, onCreated, onClose }: CreateFormProps<SelectOption> & { slug: string; collection: Collection }) {
  const form = useRecordForm({
    slug,
    collection,
    record: null,
    initialText,
    draft: "add-new",
    onSubmit: (values) => createRecord(slug, values),
    onSuccess: (created: ApiRecord) => onCreated({ value: created.id, label: recordLabel(collection, created) }),
  });
  return (
    <FormDialog form={form} title={`New ${collection.title || slug} record`} submit="Create" onClose={onClose} className="pf-form">
      <RecordFields collection={collection} />
    </FormDialog>
  );
}

function NewRecord({ slug, ...props }: CreateFormProps<SelectOption> & { slug: string }) {
  const spec = useApiSpec(slug);
  if (spec.data) return <NewRecordForm slug={slug} collection={spec.data} {...props} />;
  return (
    <Dialog open title="New record" onClose={props.onClose} footer={<Button onClick={props.onClose}>Close</Button>}>
      {spec.error ? <p className="pf-error">{errorText(spec.error)}</p> : <Spinner />}
    </Dialog>
  );
}

const creators = new Map<string, Creator<SelectOption>>();

/** "Add new …" for a list of `slug` records: its own record form in a dialog, for people who may write that API. */
export function recordCreator(slug: string, noun: string): Creator<SelectOption> {
  const key = `${slug}\n${noun}`;
  let creator = creators.get(key);
  if (!creator) {
    const Create = (props: CreateFormProps<SelectOption>) => <NewRecord slug={slug} {...props} />;
    creator = { noun, permission: `x.${slug}:write`, Form: Create };
    creators.set(key, creator);
  }
  return creator;
}

function useRecordOptions(slug: string) {
  const load = useCallback(async () => {
    const collection = await loadSpec(slug);
    const page = await listRecords(slug, collection, { filters: [], limit: MAX_LIMIT });
    return page.items.map((item) => ({ value: item.id, label: recordLabel(collection, item) }));
  }, [slug]);
  return useAsync(slug ? `records:${slug}` : null, load);
}

/** A `ref` field: the records it may point at, ending with Add new; a plain id when they cannot be listed. */
function RefField({ field }: { field: SchemaField }) {
  const to = field.refTo ?? "";
  const records = useRecordOptions(to);
  const value = useFormContext().values[field.name];
  const common = { name: field.name, label: field.label, hint: field.help };
  if (!to || records.error) return <TextField {...common} mono placeholder="id" />;
  const listed = records.data ?? [];
  const current = typeof value === "string" ? value : "";
  const options = [
    { value: "", label: records.data ? "—" : "Loading…" },
    ...listed,
    ...(current && !listed.some((option) => option.value === current) ? [{ value: current, label: current }] : []),
  ];
  return <SelectField {...common} options={options} create={recordCreator(to, field.label.toLowerCase())} />;
}

function RecordField({ field }: { field: SchemaField }) {
  const common = { name: field.name, label: field.label, hint: field.help };
  switch (field.input) {
    case "checkbox":
      return <CheckboxField {...common} />;
    case "textarea":
      return <TextAreaField {...common} rows={3} />;
    case "json":
      return <TextAreaField {...common} rows={4} mono />;
    case "select":
      return <SelectField {...common} options={[{ value: "", label: field.required ? "Pick one" : "—" }, ...(field.options ?? []).map((o) => ({ value: o, label: o }))]} />;
    default: {
      if (field.refTo === "person") return <PickerField {...common} multiple={false} create={personCreator} />;
      if (field.refTo !== undefined) return <RefField field={field} />;
      const type = field.input === "datetime" ? "datetime-local" : field.input;
      return <TextField {...common} type={type} step={field.step} min={field.min} max={field.max} />;
    }
  }
}

/** The fields of a record form, inside a `<Form>` or `FormDialog` made from `useRecordForm`. */
export function RecordFields({ collection, fields }: { collection: Collection; fields?: readonly string[] }) {
  return (
    <>
      {formFields(collection, fields).map((field) => (
        <RecordField key={field.name} field={field} />
      ))}
    </>
  );
}

/** A create/edit form generated from a collection's field schemas. */
export function RecordForm({ slug, collection, record, fields, submitLabel, onSubmit, onCancel }: RecordFormProps) {
  const form = useRecordForm({ slug, collection, record, fields, onSubmit });
  return (
    <Form form={form} className="pf-form">
      <RecordFields collection={collection} fields={fields} />
      <FormActions submit={submitLabel ?? (record ? "Save" : "Create")} onCancel={onCancel} className="pf-form__actions" />
    </Form>
  );
}
