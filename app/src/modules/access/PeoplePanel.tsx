import { useMemo, useState } from "react";

import { api } from "../../api/client";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  SearchField,
  Spinner,
  StatusDot,
  Table,
  useToast,
  type Column,
} from "../../ui";
import { useAsync } from "../../platform/useAsync";
import { SignInActions } from "./SignInActions";
import { mergeEffectiveAccess, type AccessRole, type AccessUser, type UserRoleSummary } from "./state";

interface Items<T> {
  items: T[];
}

interface PeoplePanelProps {
  roles: AccessRole[];
  canAdmin: boolean;
  onError: (message: string) => void;
}

function updatedRoles(role: string, checked: boolean, values: string[]): string[] {
  return checked ? [...new Set([...values, role])] : values.filter((value) => value !== role);
}

export function PeoplePanel({ roles, canAdmin, onError }: PeoplePanelProps) {
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [selectedUser, setSelectedUser] = useState<AccessUser | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [roleDraft, setRoleDraft] = useState<{ userId: string; roles: string[] } | null>(null);
  const [roleOverride, setRoleOverride] = useState<{ userId: string; value: UserRoleSummary } | null>(null);
  const [savingUser, setSavingUser] = useState(false);
  const [bulkRoles, setBulkRoles] = useState<string[]>([]);
  const [savingBulk, setSavingBulk] = useState(false);

  const userRequest = useAsync(query.trim(), () => api.get<Items<AccessUser>>("/api/v1/access/users", {
    search: query.trim() || undefined,
    max: 100,
  }));
  const roleRequest = useAsync(selectedUser?.id ?? null, () => api.get<UserRoleSummary>(
    `/api/v1/access/users/${selectedUser?.id ?? ""}/roles`,
  ));
  const users = userRequest.data?.items ?? [];
  const usersLoading = userRequest.loading;
  const roleData = selectedUser && roleOverride?.userId === selectedUser.id ? roleOverride.value : roleRequest.data;
  const userRoles = roleData;
  const rolesLoading = roleRequest.loading;
  const draftRoles = selectedUser && roleDraft?.userId === selectedUser.id
    ? roleDraft.roles
    : userRoles?.roles ?? [];
  const assignableRoles = useMemo(
    () => roles.filter((role) => role.kind !== "permission").toSorted((a, b) => a.name.localeCompare(b.name)),
    [roles],
  );

  function toggleSelection(id: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function saveUserRoles() {
    if (!selectedUser) return;
    setSavingUser(true);
    try {
      const answer = await api.put<UserRoleSummary>(`/api/v1/access/users/${selectedUser.id}/roles`, { roles: draftRoles });
      setRoleOverride({ userId: selectedUser.id, value: answer });
      setRoleDraft({ userId: selectedUser.id, roles: answer.roles });
      toast({ message: "Roles saved", tone: "ok" });
    } catch {
      onError("Roles could not be saved.");
    } finally {
      setSavingUser(false);
    }
  }

  async function addBulkRoles() {
    const ids = [...selectedIds];
    if (!ids.length || !bulkRoles.length) return;
    setSavingBulk(true);
    try {
      const current = await Promise.all(ids.map(async (id) => ({
        id,
        roles: await api.get<UserRoleSummary>(`/api/v1/access/users/${id}/roles`),
      })));
      await Promise.all(current.map(({ id, roles: currentRoles }) => api.put(
        `/api/v1/access/users/${id}/roles`,
        { roles: [...new Set([...currentRoles.roles, ...bulkRoles])] },
      )));
      setBulkRoles([]);
      toast({ message: `Roles added to ${ids.length} people`, tone: "ok" });
      if (selectedUser && ids.includes(selectedUser.id)) {
        const refreshed = await api.get<UserRoleSummary>(`/api/v1/access/users/${selectedUser.id}/roles`);
        setRoleOverride({ userId: selectedUser.id, value: refreshed });
        setRoleDraft({ userId: selectedUser.id, roles: refreshed.roles });
      }
    } catch {
      onError("Some assignments may have completed. Refresh the people list and check the selected roles.");
    } finally {
      setSavingBulk(false);
    }
  }

  const columns: Column<AccessUser>[] = [
    {
      key: "select",
      header: "Select",
      width: 68,
      render: (user) => (
        <Checkbox
          label={<span className="access-sr-only">Select {user.name}</span>}
          checked={selectedIds.has(user.id)}
          aria-label={`Select ${user.name}`}
          onChange={(checked) => toggleSelection(user.id, checked)}
        />
      ),
    },
    {
      key: "person",
      header: "Person",
      render: (user) => (
        <button
          type="button"
          className="access-person-select"
          aria-pressed={selectedUser?.id === user.id}
          onClick={() => setSelectedUser(user)}
        >
          <strong>{user.name}</strong>
          <span>{user.email}</span>
        </button>
      ),
    },
    { key: "state", header: "Status", render: (user) => <StatusDot tone={user.enabled ? "ok" : "neutral"} label={user.enabled ? "Enabled" : "Disabled"} /> },
  ];

  return (
    <div className="access-people-layout">
      <section className="access-list-panel" aria-labelledby="access-people-title">
        <div className="access-section-head">
          <div>
            <h2 id="access-people-title">People & roles</h2>
            <p>Choose a person to review or change their roles.</p>
          </div>
        </div>
        <div className="access-people-tools">
          <SearchField value={query} onChange={setQuery} placeholder="Search people" label="Search people" />
          {selectedIds.size ? (
            <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>Clear {selectedIds.size} selected</Button>
          ) : null}
        </div>
        {canAdmin && selectedIds.size ? (
          <section className="access-bulk" aria-labelledby="access-bulk-title">
            <div className="access-bulk__head">
              <div>
                <h3 id="access-bulk-title">Add roles to {selectedIds.size} selected</h3>
                <p>Existing roles are kept.</p>
              </div>
              <Button variant="primary" size="sm" busy={savingBulk} disabled={!bulkRoles.length} onClick={() => void addBulkRoles()}>
                Add roles
              </Button>
            </div>
            <div className="access-role-options access-role-options--inline">
              {assignableRoles.map((role) => (
                <Checkbox
                  key={role.name}
                  label={role.name}
                  checked={bulkRoles.includes(role.name)}
                  onChange={(checked) => setBulkRoles(updatedRoles(role.name, checked, bulkRoles))}
                />
              ))}
            </div>
          </section>
        ) : null}
        {userRequest.error ? (
          <EmptyState title="People could not be loaded" body="Try again to reload the list." action={<Button onClick={userRequest.refresh}>Try again</Button>} />
        ) : usersLoading ? (
          <div className="access-loading"><Spinner label="Loading people" /></div>
        ) : (
          <Table
            columns={columns}
            rows={users}
            rowKey={(user) => user.id}
            label="People and roles"
            phone="scroll"
            empty={<EmptyState title="No people found" body={query ? "Try a different search." : "People will appear here when accounts are added."} />}
          />
        )}
      </section>

      <section className="access-detail-panel" aria-labelledby="access-person-detail-title">
        {selectedUser ? (
          <>
            <div className="access-section-head">
              <div>
                <h2 id="access-person-detail-title">{selectedUser.name}</h2>
                <p>{selectedUser.email}</p>
              </div>
              <StatusDot tone={selectedUser.enabled ? "ok" : "neutral"} label={selectedUser.enabled ? "Enabled" : "Disabled"} />
            </div>
            <div className="access-person-roles">
              <div className="access-subsection-head">
                <div>
                  <h3>Assigned roles</h3>
                  <p>Direct roles assigned to this person.</p>
                </div>
                {canAdmin ? <Button variant="primary" size="sm" busy={savingUser} disabled={rolesLoading || !userRoles} onClick={() => void saveUserRoles()}>Save roles</Button> : null}
              </div>
              {roleRequest.error ? (
                <p className="access-inline-error" role="alert">This person's roles could not be loaded. <Button size="sm" variant="ghost" onClick={roleRequest.refresh}>Try again</Button></p>
              ) : rolesLoading ? (
                <div className="access-loading"><Spinner label="Loading roles" /></div>
              ) : userRoles ? canAdmin ? (
                <div className="access-role-options">
                  {assignableRoles.map((role) => (
                    <Checkbox
                      key={role.name}
                      label={role.name}
                      checked={draftRoles.includes(role.name)}
                      onChange={(checked) => {
                        if (selectedUser) setRoleDraft({ userId: selectedUser.id, roles: updatedRoles(role.name, checked, draftRoles) });
                      }}
                    />
                  ))}
                  {!assignableRoles.length ? <p className="access-muted">No assignable roles are available.</p> : null}
                </div>
              ) : (
                <div className="access-role-options">{userRoles.roles.map((role) => <Badge key={role}>{role}</Badge>)}</div>
              ) : (
                <p className="access-muted">Role details are not available.</p>
              )}
            </div>
            <EffectiveAccess userRoles={userRoles} roles={roles} />
            {canAdmin ? <SignInActions key={selectedUser.id} user={selectedUser} /> : null}
          </>
        ) : (
          <EmptyState title="Select a person" body="Effective access and role assignments will appear here." />
        )}
      </section>
    </div>
  );
}

function EffectiveAccess({ userRoles, roles }: { userRoles: UserRoleSummary | null; roles: AccessRole[] }) {
  if (!userRoles) return null;
  const permissions = mergeEffectiveAccess(userRoles.permissions, userRoles.roles, roles);
  if (!permissions.length) return <EmptyState title="No effective permissions" body="This person has no module permissions from their assigned roles." />;
  return (
    <section className="access-effective" aria-labelledby="access-effective-title">
      <div className="access-subsection-head">
        <div>
          <h3 id="access-effective-title">Effective access</h3>
          <p>Permissions are combined across assigned roles and the roles of the person’s groups.</p>
        </div>
        <Badge>{permissions.length} permissions</Badge>
      </div>
      <div className="access-matrix-wrap">
        <table className="access-permission-list" aria-label="Effective permissions and sources">
          <thead><tr><th scope="col">Module</th><th scope="col">Level</th><th scope="col">Granted by</th></tr></thead>
          <tbody>
            {permissions.map((permission) => (
              <tr key={permission.id}>
                <th scope="row">{capitalize(permission.module)}</th>
                <td>{capitalize(permission.level)}</td>
                <td>{permission.sources.length ? permission.sources.join(", ") : "A group the person is in"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
