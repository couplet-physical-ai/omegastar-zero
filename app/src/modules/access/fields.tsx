// Access's own form controls: the permission matrix of a role and the role checklist of a person or a group. Each
// binds one field of the enclosing shared form and shows its error under it, as the shared fields do.
import { useEffect } from "react";

import { Checkbox, type FieldBinding, Icon, useFormContext } from "../../ui";
import { levels, permissionMatrix, selectedPermissions, setPermission, type PermissionCatalogItem, type PermissionLevel } from "./state";

/** Registers `name` with the form and binds it as a list of strings. */
export function useListField(name: string, label: string): FieldBinding<string[]> {
  const form = useFormContext();
  const { register } = form;
  useEffect(() => {
    register(name, { label });
  }, [register, name, label]);
  const field = form.field(name);
  return { ...field, value: Array.isArray(field.value) ? (field.value as string[]) : [] } as FieldBinding<string[]>;
}

export function FieldError({ field }: { field: Pick<FieldBinding, "id" | "error"> }) {
  if (!field.error) return null;
  return (
    <span className="ui-field__error" id={`${field.id}-error`}>
      <Icon name="alert" size={13} />
      {field.error}
    </span>
  );
}

/** The permission matrix: a module's level implies the ones below it, and the field keeps the highest of each. */
export function PermissionsField({ name = "permissions", catalog, disabled }: { name?: string; catalog: readonly PermissionCatalogItem[]; disabled?: boolean }) {
  const field = useListField(name, "A permission");
  const matrix = permissionMatrix(catalog, field.value);
  const modules = [...new Set(catalog.map((permission) => permission.module))].toSorted();
  return (
    <>
      <div
        id={field.id}
        className="access-matrix-wrap"
        role="group"
        aria-label="Permissions"
        tabIndex={-1}
        aria-invalid={field.error ? true : undefined}
        aria-describedby={field.describedBy}
      >
        <table className="access-matrix" aria-label="Permission matrix">
          <thead>
            <tr>
              <th scope="col">Module</th>
              {levels.map((level) => <th key={level} scope="col">{capitalize(level)}</th>)}
            </tr>
          </thead>
          <tbody>
            {modules.map((module) => (
              <tr key={module}>
                <th scope="row">{capitalize(module)}</th>
                {levels.map((level) => (
                  <td key={level}>
                    <Checkbox
                      className="access-matrix-check"
                      label={<span className="access-sr-only">{`${capitalize(module)} ${level}`}</span>}
                      checked={matrix[module]?.[level] ?? false}
                      disabled={disabled}
                      aria-label={`${capitalize(module)} ${level}`}
                      onChange={(value) => field.onChange(selectedPermissions(setPermission(matrix, module, level as PermissionLevel, value)))}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <FieldError field={field} />
    </>
  );
}

export function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
