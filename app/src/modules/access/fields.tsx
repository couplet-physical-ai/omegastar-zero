// Access's own form controls: the permission matrix of a role and the role checklist of a person or a group. Each
// is a shared `FieldGroup`, so its legend says Required or Optional and its error shows under it.
import { Checkbox, fieldAria, FieldGroup } from "../../ui";
import { levels, permissionMatrix, selectedPermissions, setPermission, type PermissionCatalogItem, type PermissionLevel } from "./state";

/** A list field's value as strings, whatever the draft held. */
export const listValue = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);

/** The permission matrix: a module's level implies the ones below it, and the field keeps the highest of each. */
export function PermissionsField({ name = "permissions", catalog, disabled }: { name?: string; catalog: readonly PermissionCatalogItem[]; disabled?: boolean }) {
  const modules = [...new Set(catalog.map((permission) => permission.module))].toSorted();
  return (
    <FieldGroup name={name} label="Permissions">
      {(field) => {
        const matrix = permissionMatrix(catalog, listValue(field.value));
        return (
          <div className="access-matrix-wrap">
            <table className="access-matrix" aria-label="Permission matrix">
              <thead>
                <tr>
                  <th scope="col">Module</th>
                  {levels.map((level) => <th key={level} scope="col">{capitalize(level)}</th>)}
                </tr>
              </thead>
              <tbody>
                {modules.map((module, row) => (
                  <tr key={module}>
                    <th scope="row">{capitalize(module)}</th>
                    {levels.map((level, column) => (
                      <td key={level}>
                        <Checkbox
                          className="access-matrix-check"
                          label={<span className="access-sr-only">{`${capitalize(module)} ${level}`}</span>}
                          checked={matrix[module]?.[level] ?? false}
                          disabled={disabled}
                          aria-label={`${capitalize(module)} ${level}`}
                          {...(row === 0 && column === 0 ? { id: field.id, ...fieldAria(field) } : {})}
                          onChange={(value) => field.onChange(selectedPermissions(setPermission(matrix, module, level as PermissionLevel, value)))}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }}
    </FieldGroup>
  );
}

export function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
