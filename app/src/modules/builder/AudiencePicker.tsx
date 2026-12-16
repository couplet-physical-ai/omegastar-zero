import { useEffect, useId, useState } from "react";

import { Button, Checkbox, type FormApi, Icon, Input, PeoplePicker, useFormContext } from "../../ui";
import type { Audience } from "../../platform/types";

const BUILT_IN_ROLES = ["admin", "member", "guest"];

function Chips({ label, values, placeholder, suggestions, onChange }: { label: string; values: string[]; placeholder: string; suggestions?: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState("");
  const list = useId();
  const add = () => {
    const v = text.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setText("");
  };
  return (
    <div className="bd-chips">
      <span className="bd-chips__label">{label}</span>
      <div className="bd-chips__row">
        {values.map((v) => (
          <span className="bd-chip" key={v}>
            {v}
            <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))}>
              ×
            </button>
          </span>
        ))}
        <Input
          aria-label={`Add to ${label.toLowerCase()}`}
          value={text}
          placeholder={placeholder}
          list={suggestions ? list : undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add();
            }
          }}
          className="bd-chips__input"
        />
        {text.trim() ? (
          <Button size="sm" onClick={add}>
            Add
          </Button>
        ) : null}
        {suggestions ? (
          <datalist id={list}>
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        ) : null}
      </div>
    </div>
  );
}

interface AudiencePickerProps {
  value: Audience;
  onChange: (a: Audience) => void;
  id?: string;
  labelledBy?: string;
  describedBy?: string;
  invalid?: boolean;
}

/** Who something reaches: everyone, or listed roles, groups and people. People are kept by email, as audiences match them. */
export function AudiencePicker({ value, onChange, id, labelledBy, describedBy, invalid }: AudiencePickerProps) {
  return (
    <div className="bd-audience" id={id} role="group" tabIndex={id ? -1 : undefined} aria-labelledby={labelledBy} aria-describedby={describedBy} aria-invalid={invalid || undefined}>
      <Checkbox label="Everyone signed in" checked={value.everyone} onChange={(everyone) => onChange({ ...value, everyone })} />
      {value.everyone ? null : (
        <>
          <Chips label="Roles" values={value.roles} placeholder="admin, member…" suggestions={BUILT_IN_ROLES} onChange={(roles) => onChange({ ...value, roles })} />
          <Chips label="Groups" values={value.groups} placeholder="Group name" onChange={(groups) => onChange({ ...value, groups })} />
          <div className="bd-chips">
            <span className="bd-chips__label">People</span>
            <PeoplePicker by="email" label="Add people" value={value.people} onChange={(people) => onChange({ ...value, people })} />
          </div>
        </>
      )}
    </div>
  );
}

/** An audience as a field of the shared form: the picker under its label, with the field's error below it. */
export function AudienceField({ name, label, form: explicit }: { name: string; label: string; form?: FormApi<never> }) {
  const form = useFormContext(explicit);
  const { register } = form;
  useEffect(() => {
    register(name, { label });
  }, [register, name, label]);
  const field = form.field(name);
  return (
    <div className="ui-field">
      <span className="bd-label" id={`${field.id}-label`}>
        {label}
      </span>
      <AudiencePicker
        id={field.id}
        labelledBy={`${field.id}-label`}
        describedBy={field.describedBy}
        invalid={Boolean(field.error)}
        value={field.value as Audience}
        onChange={field.onChange}
      />
      {field.error ? (
        <span className="ui-field__error" id={`${field.id}-error`}>
          <Icon name="alert" size={13} />
          {field.error}
        </span>
      ) : null}
    </div>
  );
}
