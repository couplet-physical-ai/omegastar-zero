import { useId, useState } from "react";

import { Button, Checkbox, Input } from "../../ui";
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

/** Who something reaches: everyone, or listed roles, groups and people. */
export function AudiencePicker({ value, onChange }: { value: Audience; onChange: (a: Audience) => void }) {
  return (
    <div className="bd-audience">
      <Checkbox label="Everyone signed in" checked={value.everyone} onChange={(everyone) => onChange({ ...value, everyone })} />
      {value.everyone ? null : (
        <>
          <Chips label="Roles" values={value.roles} placeholder="admin, member…" suggestions={BUILT_IN_ROLES} onChange={(roles) => onChange({ ...value, roles })} />
          <Chips label="Groups" values={value.groups} placeholder="Group name" onChange={(groups) => onChange({ ...value, groups })} />
          <Chips label="People" values={value.people} placeholder="name@example.com" onChange={(people) => onChange({ ...value, people })} />
        </>
      )}
    </div>
  );
}
