import { useId, useState } from "react";

import { Button, Checkbox, FieldGroup, fieldAria, type FormApi, Input, PeoplePicker } from "../../ui";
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
  /** The id and aria wiring of the first control, where the focus lands when the audience has an error. */
  first?: { id: string } & Partial<ReturnType<typeof fieldAria>>;
}

/**
 * Who something reaches: everyone, or listed roles, groups and people. People are kept by email, as audiences match
 * them. It sits in a fieldset whose legend names it: `AudienceField` in a form, `SettingGroup` in the layout editor.
 */
export function AudiencePicker({ value, onChange, first }: AudiencePickerProps) {
  return (
    <div className="bd-audience">
      <Checkbox label="Everyone signed in" checked={value.everyone} onChange={(everyone) => onChange({ ...value, everyone })} {...first} />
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

/** An audience as a field of the shared form: the picker under a legend that says Required or Optional, its error below. */
export function AudienceField({ name, label, form }: { name: string; label: string; form?: FormApi<never> }) {
  return (
    <FieldGroup name={name} label={label} form={form}>
      {(field) => <AudiencePicker first={{ id: field.id, ...fieldAria(field) }} value={field.value as Audience} onChange={field.onChange} />}
    </FieldGroup>
  );
}
