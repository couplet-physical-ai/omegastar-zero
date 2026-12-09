import { useMemo, useState, type FormEvent } from "react";

import { api } from "../../api/client";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  Input,
  StatusDot,
  useToast,
} from "../../ui";
import {
  levels,
  permissionMatrix,
  selectedPermissions,
  setPermission,
  type AccessRole,
  type PermissionCatalogItem,
  type PermissionLevel,
  type PermissionMatrix,
} from "./state";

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
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [matrix, setMatrix] = useState<PermissionMatrix>(() => permissionMatrix(catalog));
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roleList = useMemo(
    () => roles.filter((role) => role.kind !== "permission").toSorted((a, b) => a.name.localeCompare(b.name)),
    [roles],
  );
  const selectedRole = roleList.find((role) => role.name === selectedName) ?? null;
  const modules = [...new Set(catalog.map((permission) => permission.module))].toSorted();

  function beginCreate() {
    setEditing(false);
    setSelectedName(null);
    setName("");
    setDescription("");
    setMatrix(permissionMatrix(catalog));
    setError(null);
    setCreating(true);
  }

  function beginEdit(role: AccessRole) {
    setCreating(false);
    setDescription(role.description);
    setMatrix(permissionMatrix(catalog, role.permissions));
    setError(null);
    setEditing(true);
  }

  async function saveRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedRole) return;
    setSaving(true);
    setError(null);
    try {
      await api.put<AccessRole>(`/api/v1/access/roles/${encodeURIComponent(selectedRole.name)}`, {
        description: description.trim(),
        permissions: selectedPermissions(matrix),
      });
      await onRolesChanged();
      setEditing(false);
      toast({ message: "Role updated", tone: "ok" });
    } catch {
      setError("The role could not be saved.");
      onError("The role could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  async function createRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const permissions = selectedPermissions(matrix);
    if (!permissions.length) {
      setError("Select at least one permission.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await api.post<AccessRole>("/api/v1/access/roles", {
        name: name.trim(),
        description: description.trim(),
        permissions,
      });
      await onRolesChanged();
      setCreating(false);
      setSelectedName(created.name);
      toast({ message: "Role created", tone: "ok" });
    } catch {
      setError("The role could not be created. Check the name and try again.");
      onError("The role could not be created.");
    } finally {
      setSaving(false);
    }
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
                }}
              >
                <span className="access-role-item__name">{role.name}</span>
                <span className="access-role-item__meta">
                  <Badge>{role.kind === "builtin" ? "Built-in" : "Custom"}</Badge>
                  <span>{role.permissions.length} permissions</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="access-detail-panel" aria-live="polite">
        {creating || (editing && selectedRole) ? (
          <>
            <div className="access-section-head">
              <div>
                <h2>{editing && selectedRole ? `Edit ${selectedRole.name}` : "Create a custom role"}</h2>
                <p>Choose the highest access level needed in each module.</p>
              </div>
              <StatusDot tone="neutral" label={editing ? "Editing" : "New role"} />
            </div>
            <form className="access-role-form" onSubmit={(event) => void (editing ? saveRole(event) : createRole(event))}>
              {editing ? null : <Field label="Role name" hint="Lowercase letters, numbers, dots, hyphens, and underscores.">
                {(id) => (
                  <Input
                    id={id}
                    name="role-name"
                    required
                    pattern="(?:[a-z0-9._]|-)+"
                    maxLength={63}
                    autoComplete="off"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                )}
              </Field>}
              <Field label="Description">
                {(id) => (
                  <Input
                    id={id}
                    name="role-description"
                    maxLength={200}
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                )}
              </Field>
              <div className="access-matrix-wrap">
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
                        {levels.map((level) => {
                          const checked = matrix[module]?.[level] ?? false;
                          return (
                            <td key={level}>
                              <Checkbox
                                className="access-matrix-check"
                                label={<span className="access-sr-only">{`${capitalize(module)} ${level}`}</span>}
                                checked={checked}
                                disabled={!canAdmin}
                                aria-label={`${capitalize(module)} ${level}`}
                                onChange={(value) => setMatrix((current) => setPermission(current, module, level as PermissionLevel, value))}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {error ? <p className="access-inline-error" role="alert">{error}</p> : null}
              {canAdmin ? (
                <div className="access-form-actions">
                  <Button type="button" onClick={() => { setCreating(false); setEditing(false); }}>Cancel</Button>
                  <Button type="submit" variant="primary" busy={saving}>{editing ? "Save role" : "Create role"}</Button>
                </div>
              ) : null}
            </form>
          </>
        ) : selectedRole ? (
          <>
            <div className="access-section-head">
              <div>
                <div className="access-title-line">
                  <h2>{selectedRole.name}</h2>
                  <Badge>{selectedRole.kind === "builtin" ? "Built-in" : "Custom"}</Badge>
                </div>
                <p>{selectedRole.description || (selectedRole.kind === "builtin" ? "A built-in role." : "Custom permission set.")}</p>
              </div>
              {canAdmin && selectedRole.kind === "custom" ? (
                <div className="access-form-actions">
                  <Button onClick={() => beginEdit(selectedRole)}>Edit permissions</Button>
                  <Button variant="danger" onClick={() => setDeleteDialogOpen(true)}>Delete role</Button>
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
            body="Choose a role to review its permissions, or create a custom role."
            action={canAdmin ? <Button variant="primary" onClick={beginCreate}>Create role</Button> : null}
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
                <th scope="row">{capitalize(item?.module ?? permission.split(":")[0] ?? permission)}</th>
                <td>{capitalize(item?.level ?? permission.split(":")[1] ?? "access")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
