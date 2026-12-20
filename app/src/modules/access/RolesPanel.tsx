import { useMemo, useRef, useState } from "react";

import { api } from "../../api/client";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Form,
  FormActions,
  formKey,
  StatusDot,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { PermissionCell, PermissionsField } from "./fields";
import { newRoleRules, roleServerCodes, type RoleValues } from "./rules";
import { revealDetail } from "./reveal";
import { leftByModule, moduleLabel, roleBadge, roleDescription, rolePermissions, roleTitle, type AccessRole, type PermissionCatalogItem } from "./state";

interface RolesPanelProps {
  roles: AccessRole[];
  catalog: PermissionCatalogItem[];
  canAdmin: boolean;
  onRolesChanged: () => Promise<void>;
  onError: (message: string) => void;
}

export function RolesPanel({ roles, catalog, canAdmin, onRolesChanged, onError }: RolesPanelProps) {
  const toast = useToast();
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const roleList = useMemo(
    () => roles.filter((role) => role.kind !== "permission").toSorted((a, b) => a.name.localeCompare(b.name)),
    [roles],
  );
  const selectedRole = roleList.find((role) => role.name === selectedName) ?? null;
  const detail = useRef<HTMLElement>(null);

  function beginCreate() {
    setEditing(false);
    setSelectedName(null);
    setCreating(true);
    revealDetail(detail.current);
  }

  function beginEdit() {
    setCreating(false);
    setEditing(true);
  }

  const close = () => {
    setCreating(false);
    setEditing(false);
  };

  async function saved(role: AccessRole, created: boolean) {
    close();
    try {
      await onRolesChanged();
    } catch {
      onError("The role was saved, but the role list could not be loaded again. Refresh the page.");
    }
    setSelectedName(role.name);
    toast({ message: created ? "Role created" : "Role updated", tone: "ok" });
  }

  async function deleteRole() {
    if (!selectedRole || selectedRole.kind !== "custom") return;
    setDeleting(true);
    try {
      await api.del(`/api/v1/access/roles/${encodeURIComponent(selectedRole.name)}`);
      setSelectedName(null);
      setDeleteDialogOpen(false);
      await onRolesChanged();
      toast({ message: "Role deleted", tone: "ok" });
    } catch {
      onError("The role could not be deleted.");
    } finally {
      setDeleting(false);
    }
  }

  if (!roles.length) return <EmptyState title="No roles available" body="The server did not return any roles." />;

  return (
    <div className="access-roles-layout">
      <section className="access-list-panel" aria-labelledby="access-role-list-title">
        <div className="access-section-head">
          <div>
            <h2 id="access-role-list-title">Roles</h2>
            <p>Built-in access and custom permission sets.</p>
          </div>
          {canAdmin ? <Button variant="primary" onClick={beginCreate}>Create role</Button> : null}
        </div>
        <ul className="access-role-list">
          {roleList.map((role) => (
            <li key={role.name}>
              <button
                type="button"
                className="access-role-item"
                aria-current={selectedName === role.name ? "true" : undefined}
                onClick={() => {
                  setCreating(false);
                  setEditing(false);
                  setSelectedName(role.name);
                  revealDetail(detail.current);
                }}
              >
                <span className="access-role-item__name">{roleTitle(role.name)}</span>
                <span className="access-role-item__meta">
                  <Badge>{roleBadge(role, catalog)}</Badge>
                  <span>{role.permissions.length} permissions</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section ref={detail} className="access-detail-panel" aria-live="polite">
        {creating || (editing && selectedRole) ? (
          <>
            <div className="access-section-head">
              <div>
                <h2>{editing && selectedRole ? `Edit ${selectedRole.name}` : "Create a custom role"}</h2>
                <p>Choose the highest access level needed in each module.</p>
              </div>
              <StatusDot tone="neutral" label={editing ? "Editing" : "New role"} />
            </div>
            <RoleForm
              key={editing && selectedRole ? selectedRole.name : "new"}
              role={editing ? selectedRole : null}
              catalog={catalog}
              canAdmin={canAdmin}
              onSaved={(role, created) => void saved(role, created)}
              onCancel={close}
            />
          </>
        ) : selectedRole ? (
          <>
            <div className="access-section-head">
              <div>
                <div className="access-title-line">
                  <h2>{roleTitle(selectedRole.name)}</h2>
                  <Badge>{roleBadge(selectedRole, catalog)}</Badge>
                </div>
                <p>
                  {leftByModule(selectedRole, catalog)
                    ? "A module this server no longer runs made this role. Delete it, or keep it for when the module comes back."
                    : roleDescription(selectedRole)}
                </p>
              </div>
              {canAdmin && selectedRole.kind === "custom" ? (
                <div className="access-form-actions">
                  <Button onClick={beginEdit}>Edit permissions</Button>
                  <Button variant="ghost" icon="trash" onClick={() => setDeleteDialogOpen(true)}>
                    Delete role
                  </Button>
                </div>
              ) : null}
            </div>
            {selectedRole.kind === "builtin" ? (
              <p className="access-note">Built-in roles are read-only.</p>
            ) : null}
            <PermissionList permissions={selectedRole.permissions} catalog={catalog} />
          </>
        ) : (
          <EmptyState
            title="Select a role"
            body={canAdmin ? "Choose a role to review its permissions, or make a custom one with Create role." : "Choose a role to review its permissions."}
          />
        )}
      </section>
      <Dialog
        open={deleteDialogOpen}
        title={`Delete ${selectedRole?.name ?? "role"}?`}
        onClose={() => setDeleteDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>Keep role</Button>
            <Button variant="danger" busy={deleting} onClick={() => void deleteRole()}>Delete role</Button>
          </>
        }
      >
        <p>This removes the role from this list and people who were assigned it.</p>
      </Dialog>
    </div>
  );
}

interface RoleFormProps {
  /** The custom role to edit, or null to create one. */
  role: AccessRole | null;
  catalog: PermissionCatalogItem[];
  canAdmin: boolean;
  onSaved: (role: AccessRole, created: boolean) => void;
  onCancel: () => void;
}

function RoleForm({ role, catalog, canAdmin, onSaved, onCancel }: RoleFormProps) {
  const form = useForm({
    formKey: role ? formKey("access", "role-edit", role.name) : formKey("access", "role", "new"),
    initial: {
      name: role?.name ?? "",
      description: role?.description ?? "",
      permissions: role ? rolePermissions(catalog, role.permissions) : [],
    },
    rules: role ? {} : newRoleRules,
    serverCodes: roleServerCodes,
    onSubmit: (values: RoleValues) => {
      const body = { description: values.description.trim(), permissions: values.permissions };
      return role
        ? api.put<AccessRole>(`/api/v1/access/roles/${encodeURIComponent(role.name)}`, body)
        : api.post<AccessRole>("/api/v1/access/roles", { name: values.name.trim(), ...body });
    },
    onSuccess: (saved) => onSaved(saved, !role),
  });
  return (
    <Form form={form} className="access-role-form" aria-label={role ? `Edit ${role.name}` : "Create a custom role"}>
      {role ? null : <TextField name="name" label="Role name" hint="Lowercase letters, numbers, dots, hyphens, and underscores." autoComplete="off" />}
      <TextField name="description" label="Description" autoComplete="off" />
      <PermissionsField catalog={catalog} disabled={!canAdmin} />
      {canAdmin ? <FormActions submit={role ? "Save role" : "Create role"} onCancel={onCancel} className="access-form-actions" /> : null}
    </Form>
  );
}

function PermissionList({ permissions, catalog }: { permissions: string[]; catalog: PermissionCatalogItem[] }) {
  const sorted = permissions.toSorted((a, b) => a.localeCompare(b));
  if (!sorted.length) return <EmptyState title="No permissions" body="This role does not grant module permissions." />;
  return (
    <div className="access-matrix-wrap">
      <table className="access-permission-list" aria-label="Role permissions">
        <thead><tr><th scope="col">Module</th><th scope="col">Level</th></tr></thead>
        <tbody>
          {sorted.map((permission) => {
            const item = catalog.find((entry) => entry.id === permission);
            return (
              <tr key={permission}>
                <th scope="row">{moduleLabel(item?.module ?? permission.split(":")[0] ?? permission)}</th>
                <td><PermissionCell id={permission} level={item?.level ?? permission.split(":")[1] ?? "access"} catalog={catalog} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
