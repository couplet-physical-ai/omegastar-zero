import { Button, Checkbox, cx, useCreateEntry } from "../../ui";
import { roleCreator } from "./creators";
import { FieldError, useListField } from "./fields";
import type { AccessRole } from "./state";

interface RolesFieldProps {
  name?: string;
  /** The roles that may be granted, in the order to show them. */
  roles: readonly AccessRole[];
  /** The id of the heading that names the list. */
  labelledBy: string;
  inline?: boolean;
  /** Hears about a role created from the list, so the page can load the roles again. */
  onRoleCreated?: (role: AccessRole) => void;
}

/** Roles to grant, as checkboxes; the list ends with "Add new role…", which creates one and checks it. */
export function RolesField({ name = "roles", roles, labelledBy, inline, onRoleCreated }: RolesFieldProps) {
  const field = useListField(name, "Roles");
  const entry = useCreateEntry(roleCreator, (role: AccessRole) => {
    field.onChange([...new Set([...field.value, role.name])]);
    onRoleCreated?.(role);
  });
  const listed = roles.map((role) => role.name);
  const shown = [...listed, ...field.value.filter((role) => !listed.includes(role))];
  const toggle = (role: string, checked: boolean) =>
    field.onChange(checked ? [...new Set([...field.value, role])] : field.value.filter((value) => value !== role));
  return (
    <>
      <div
        id={field.id}
        className={cx("access-role-options", inline && "access-role-options--inline")}
        role="group"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        aria-invalid={field.error ? true : undefined}
        aria-describedby={field.describedBy}
      >
        {shown.map((role) => (
          <Checkbox key={role} label={role} checked={field.value.includes(role)} onChange={(checked) => toggle(role, checked)} />
        ))}
        {!shown.length ? <p className="access-muted">No assignable roles are available.</p> : null}
        {entry.allowed ? (
          <Button size="sm" variant="ghost" onClick={() => entry.start()}>
            {entry.label}
          </Button>
        ) : null}
      </div>
      <FieldError field={field} />
      {entry.dialog}
    </>
  );
}
