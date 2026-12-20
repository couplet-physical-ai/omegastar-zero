/**
 * "Required" or "Optional" beside every label, read from the same rule that validates the field.
 * It stays out of the field's accessible name: a screen reader hears "required" from the control's own attribute.
 * The shared form and the plain `Field` both draw it, so a mark looks the same in every form.
 */
export function FieldMark({ required }: { required: boolean }) {
  return (
    <span className="ui-field__mark" aria-hidden="true">
      {required ? "Required" : "Optional"}
    </span>
  );
}
