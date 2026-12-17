// The layout editor's settings of a layer, a page or a view.
// Each edit is an op on the selected layer, so the settings are parts of the layout form's one `overlays` value.
// They have no rules of their own, and none of them is needed.
// They say "Optional", the way the form fields beside them say Required or Optional.
import { type ReactNode, useId } from "react";

import { Checkbox, cx, FieldMark } from "../../ui";

/** A labelled setting; the control comes from `children`, given its id and the id of its hint. */
export function SettingField({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: (id: string, describedBy: string | undefined) => ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="ui-field">
      <label className="ui-field__label" htmlFor={id}>
        {label}
        <FieldMark required={false} />
      </label>
      {children(id, hintId)}
      {hint ? (
        <span className="ui-field__hint" id={hintId}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** A setting made of several controls (a checkbox list, an audience), under a legend. */
export function SettingGroup({ label, className, children }: { label: ReactNode; className?: string; children: ReactNode }) {
  return (
    <fieldset className={cx("ui-field", "ui-field--group", className)}>
      <legend className="ui-field__label">
        {label}
        <FieldMark required={false} />
      </legend>
      {children}
    </fieldset>
  );
}

/** An on/off setting, its label beside the box. */
export function SettingCheck({ label, checked, onChange }: { label: ReactNode; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Checkbox
      label={
        <>
          {label}
          <FieldMark required={false} />
        </>
      }
      checked={checked}
      onChange={onChange}
    />
  );
}
