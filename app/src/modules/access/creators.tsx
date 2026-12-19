// "Add new …" for Access's lists: a group or a custom role.
// Each is created in its own small form, then picked in the list that asked.
// The server lets only Access admins create either:
// `createGroup` and `createRole` in `server/src/modules/identity/access.ts` require `access:admin`.
import { api } from "../../api/client";
import { useAsync } from "../../platform/useAsync";
import { type CreateFormProps, type Creator, FormDialog, formKey, SelectField, type SelectOption, Spinner, TextField, useForm } from "../../ui";
import { PermissionsField } from "./fields";
import { groupRules, groupServerCodes, newRoleRules, roleServerCodes, type GroupValues, type RoleValues } from "./rules";
import type { AccessGroup, AccessRole, PermissionCatalogItem } from "./state";

const ADMIN = "access:admin";

interface Items<T> {
  items: T[];
}

export interface NewGroupProps extends CreateFormProps<SelectOption> {
  /** The parent the new group starts under; empty for the top level. */
  parentId?: string;
  /** The groups to choose a parent from, when the page has them; otherwise the dialog loads them. */
  groups?: readonly AccessGroup[];
  /** The parent list offers "Add new group…" too. */
  createParent?: boolean;
}

/** Creates a group under a parent; hands back its id and path. */
export function NewGroupDialog({ initialText, onCreated, onClose, parentId = "", groups, createParent = false }: NewGroupProps) {
  const loaded = useAsync(groups ? null : "access-groups", () => api.get<Items<AccessGroup>>("/api/v1/access/groups"));
  const known = groups ?? loaded.data?.items ?? [];
  const form = useForm({
    formKey: formKey("access", "group", createParent ? "new" : "new-from-list", parentId || "top"),
    initial: { name: initialText, parent_id: parentId },
    rules: groupRules,
    serverCodes: groupServerCodes,
    onSubmit: (values: GroupValues) => api.post<AccessGroup>("/api/v1/access/groups", { name: values.name.trim(), parent_id: values.parent_id || null }),
    onSuccess: (group) => onCreated({ value: group.id, label: group.path }),
  });
  const parents: SelectOption[] = [{ value: "", label: "Top level" }, ...known.map((group) => ({ value: group.id, label: group.path }))];
  return (
    <FormDialog form={form} title="Add a group" submit="Create group" onClose={onClose} className="access-role-form">
      <TextField name="name" label="Group name" hint="Use a short name with no / characters." autoComplete="off" autoFocus />
      <SelectField name="parent_id" label="Parent group" options={parents} create={createParent ? groupCreator : undefined} />
    </FormDialog>
  );
}

function NewGroupFromList(props: CreateFormProps<SelectOption>) {
  return <NewGroupDialog {...props} />;
}

const roleFromName = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, "-");

/** Creates a custom role from permissions; hands back the role. */
function NewRole({ initialText, onCreated, onClose }: CreateFormProps<AccessRole>) {
  const catalog = useAsync("access-permissions", () => api.get<Items<PermissionCatalogItem>>("/api/v1/access/permissions"));
  const form = useForm({
    formKey: formKey("access", "role", "new-from-list"),
    initial: { name: roleFromName(initialText), description: "", permissions: [] as string[] },
    rules: newRoleRules,
    serverCodes: roleServerCodes,
    onSubmit: (values: RoleValues) =>
      api.post<AccessRole>("/api/v1/access/roles", { name: values.name.trim(), description: values.description.trim(), permissions: values.permissions }),
    onSuccess: (role) => onCreated(role),
  });
  return (
    <FormDialog form={form} title="Create a custom role" submit="Create role" onClose={onClose} wide className="access-role-form">
      <TextField name="name" label="Role name" hint="Lowercase letters, numbers, dots, hyphens, and underscores." autoComplete="off" autoFocus />
      <TextField name="description" label="Description" autoComplete="off" />
      {catalog.data ? (
        <PermissionsField catalog={catalog.data.items} />
      ) : catalog.error ? (
        <p className="access-inline-error" role="alert">The permissions could not be loaded. Close this and try again.</p>
      ) : (
        <div className="access-loading"><Spinner label="Loading permissions" /></div>
      )}
    </FormDialog>
  );
}

export const groupCreator: Creator<SelectOption> = { noun: "group", permission: ADMIN, Form: NewGroupFromList };
export const roleCreator: Creator<AccessRole> = { noun: "role", permission: ADMIN, Form: NewRole };
