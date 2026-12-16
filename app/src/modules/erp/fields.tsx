// What the ERP forms add to the shared form: a field for the `Lookup` combobox, checks that hang on other values,
// and server field names that differ from the form's.
import type { FormEvent } from "react";

import { ApiError } from "../../api/client";
import { type Creator, type FieldErrors, type FormApi, FormField, type FormRules, type FormValues, validate } from "../../ui";
import { type LookupOption, Lookup } from "./parts";

/**
 * `form` with more checks on submit beside its rules, so every problem shows at once: rules that hang on another
 * value (a field needed for one choice only) and the cells of each line, which are not fields of their own.
 */
export function withChecks<V extends FormValues>(form: FormApi<V>, rules: FormRules<V>, more: (values: V) => FieldErrors): FormApi<V> {
  const submit = async (event?: FormEvent): Promise<boolean> => {
    const extra = more(form.values);
    if (!Object.keys(extra).length) return form.submit(event);
    event?.preventDefault();
    event?.stopPropagation();
    form.fail({ code: "erp_invalid", fields: { ...validate(form.values, rules, form.labels), ...extra } });
    return false;
  };
  return { ...form, submit, formProps: { ...form.formProps, onSubmit: (event) => void submit(event) } };
}

/** `error` with its `error.fields` names passed through `rename`, for a body whose names differ from the form's. */
export function renameFields(error: unknown, rename: (name: string) => string): unknown {
  if (!(error instanceof ApiError) || !Object.keys(error.fields).length) return error;
  const fields = Object.fromEntries(Object.entries(error.fields).map(([name, message]) => [rename(name), message]));
  return new ApiError(error.status, error.code, error.message, error.hint, fields);
}

interface LookupFieldProps {
  name: string;
  label: string;
  hint?: string;
  search: (query: string) => Promise<LookupOption[]>;
  placeholder: string;
  create?: Creator<LookupOption>;
  onPick?: (option: LookupOption | null) => void;
}

/** A form field whose value is the `LookupOption` picked in a `Lookup`. */
export function LookupField({ name, label, hint, search, placeholder, create, onPick }: LookupFieldProps) {
  return (
    <FormField name={name} label={label} hint={hint}>
      {(field) => (
        <Lookup
          id={field.id}
          name={field.name}
          value={(field.value as LookupOption | null | undefined) ?? null}
          onChange={(option) => {
            field.onChange(option);
            onPick?.(option);
          }}
          search={search}
          placeholder={placeholder}
          create={create}
          invalid={Boolean(field.error)}
          describedBy={field.describedBy}
        />
      )}
    </FormField>
  );
}

