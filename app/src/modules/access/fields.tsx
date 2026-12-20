// Access's own form controls: the permission matrix of a role and the role checklist of a person or a group. Each
// is a shared `FieldGroup`, so its legend says Required or Optional and its error shows under it.
import { Checkbox, fieldAria, FieldGroup } from "../../ui";
import {
  isLevel,
  levels,
  moduleLabel,
  ownPermissions,
  permissionMatrix,
  selectedPermissions,
  setPermission,
  type PermissionCatalogItem,
  type PermissionLevel,
} from "./state";

/** A list field's value as strings, whatever the draft held. */
export const listValue = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);

/** The permission matrix: a module's level implies the ones below it, and the field keeps the highest of each.
 * A module's own permissions, such as `drive:share_public`, follow as checkboxes with what each allows. */
export function PermissionsField({ name = "permissions", catalog, disabled }: { name?: string; catalog: readonly PermissionCatalogItem[]; disabled?: boolean }) {
  const modules = [...new Set(catalog.filter((permission) => isLevel(permission.level)).map((permission) => permission.module))].toSorted((a, b) =>
    moduleLabel(a).localeCompare(moduleLabel(b)),
  );
  const own = ownPermissions(catalog);
  return (
    <FieldGroup name={name} label="Permissions">
      {(field) => {
        const value = listValue(field.value);
        const matrix = permissionMatrix(catalog, value);
        const ownHeld = own.filter((item) => value.includes(item.id)).map((item) => item.id);
        const submit = (levelsHeld: string[], ownIds: string[]) =>
          field.onChange([...levelsHeld, ...own.filter((item) => ownIds.includes(item.id)).map((item) => item.id)]);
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
                    <th scope="row">{moduleLabel(module)}</th>
                    {levels.map((level, column) => (
                      <td key={level}>
                        <Checkbox
                          className="access-matrix-check"
                          label={<span className="access-sr-only">{`${moduleLabel(module)} ${level}`}</span>}
                          checked={matrix[module]?.[level] ?? false}
                          disabled={disabled}
                          aria-label={`${moduleLabel(module)} ${level}`}
                          {...(row === 0 && column === 0 ? { id: field.id, ...fieldAria(field) } : {})}
                          onChange={(checked) => submit(selectedPermissions(setPermission(matrix, module, level as PermissionLevel, checked)), ownHeld)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {own.length ? (
              <ul className="access-own-permissions" aria-label="More permissions">
                {own.map((item) => (
                  <li key={item.id}>
                    <Checkbox
                      label={<OwnPermission text={`${moduleLabel(item.module)}: ${ownPermissionText(item)}`} id={item.id} />}
                      checked={ownHeld.includes(item.id)}
                      disabled={disabled}
                      onChange={(checked) =>
                        submit(selectedPermissions(matrix), checked ? [...ownHeld, item.id] : ownHeld.filter((id) => id !== item.id))
                      }
                    />
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      }}
    </FieldGroup>
  );
}

/** What a module's own permission allows, as the server describes it, else its name in words. */
export function ownPermissionText(item: PermissionCatalogItem): string {
  if (item.description) return item.description;
  if (Object.hasOwn(OWN_PERMISSION_TEXT, item.id)) return OWN_PERMISSION_TEXT[item.id] as string;
  const words = item.level.replace(/[_-]+/g, " ");
  return capitalize(words);
}

/** What known own permissions allow, for when the catalogue has not loaded or a module gave no description. */
const OWN_PERMISSION_TEXT: Record<string, string> = {
  "drive:share_public": "Make public links to files and folders",
  "erp:approve": "Act on approvals and cancel posted documents",
};

/**
 * The level column of a permission: Read, Write or Admin, else what the module's own permission allows.
 * Under it goes its id, such as `notes:share`, which the API and `omzero` take.
 */
export function PermissionCell({ id, level, catalog }: { id: string; level: string; catalog: readonly PermissionCatalogItem[] }) {
  const text = permissionText(id, level, catalog);
  if (isLevel(level)) return <>{text}</>;
  return <OwnPermission text={text} id={id} />;
}

/** A module's own permission: what it allows, then its id, muted. */
function OwnPermission({ text, id }: { text: string; id: string }) {
  return (
    <span className="access-permission">
      <span>{text}</span>
      <code className="access-permission__id">{id}</code>
    </span>
  );
}

/** The level column's text for a permission: Read, Write or Admin, else what the module's own permission allows. */
export function permissionText(id: string, level: string, catalog: readonly PermissionCatalogItem[]): string {
  if (isLevel(level)) return capitalize(level);
  const item = catalog.find((entry) => entry.id === id);
  return ownPermissionText(item ?? { id, module: id.split(":")[0] ?? id, level });
}

export function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
