import { Button, Checkbox, cx, fieldAria, FieldGroup, type FieldBinding, useCreateEntry } from "../../ui";
import { roleCreator } from "./creators";
import { listValue } from "./fields";
import { roleTitle, type AccessRole } from "./state";

interface RolesFieldProps {
  name?: string;
  /** The roles that may be granted, in the order to show them. */
  roles: readonly AccessRole[];
  /** The list's legend, which says Required or Optional. */
  label: string;
  inline?: boolean;
  /** Hears about a role created from the list, so the page can load the roles again. */
  onRoleCreated?: (role: AccessRole) => void;
}

/** Roles to grant, as checkboxes; the list ends with "Add new role…", which creates one and checks it. */
export function RolesField({ name = "roles", roles, label, inline, onRoleCreated }: RolesFieldProps) {
  return (
    <FieldGroup name={name} label={label}>
      {(field) => <RoleOptions field={field} roles={roles} inline={inline} onRoleCreated={onRoleCreated} />}
    </FieldGroup>
  );
}

function RoleOptions({ field, roles, inline, onRoleCreated }: { field: FieldBinding; roles: readonly AccessRole[]; inline?: boolean; onRoleCreated?: (role: AccessRole) => void }) {
  const value = listValue(field.value);
  const entry = useCreateEntry(roleCreator, (role: AccessRole) => {
    field.onChange([...new Set([...value, role.name])]);
    onRoleCreated?.(role);
  });
  const listed = roles.map((role) => role.name);
  const shown = [...listed, ...value.filter((role) => !listed.includes(role))];
  const toggle = (role: string, checked: boolean) => field.onChange(checked ? [...new Set([...value, role])] : value.filter((item) => item !== role));
  return (
    <div className={cx("access-role-options", inline && "access-role-options--inline")}>
      {shown.map((role, index) => (
        <Checkbox
          key={role}
          label={roleTitle(role)}
          checked={value.includes(role)}
          onChange={(checked) => toggle(role, checked)}
          {...(index === 0 ? { id: field.id, ...fieldAria(field) } : {})}
        />
      ))}
      {!shown.length ? <p className="access-muted">No assignable roles are available.</p> : null}
      {entry.allowed ? (
        <Button size="sm" variant="ghost" onClick={() => entry.start()}>
          {entry.label}
        </Button>
      ) : null}
      {entry.dialog}
    </div>
  );
}
