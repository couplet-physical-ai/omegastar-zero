import { useMemo, useRef, useState } from "react";

import { api } from "../../api/client";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Form,
  formKey,
  SearchField,
  Spinner,
  StatusDot,
  SubmitButton,
  Table,
  useForm,
  useToast,
  type Column,
} from "../../ui";
import { useAsync } from "../../platform/useAsync";
import { PermissionCell } from "./fields";
import { RolesField } from "./RolesField";
import { rolesServerCodes, type RolesValues } from "./rules";
import { revealDetail } from "./reveal";
import { SignInActions } from "./SignInActions";
import { mergeEffectiveAccess, moduleLabel, roleTitle, type AccessRole, type AccessUser, type PermissionCatalogItem, type UserRoleSummary } from "./state";

interface Items<T> {
  items: T[];
}

interface PeoplePanelProps {
  roles: AccessRole[];
  /** The permission catalogue, so a module's own permission shows what it allows. */
  catalog?: readonly PermissionCatalogItem[];
  canAdmin: boolean;
  onRolesChanged: () => Promise<void>;
  onError: (message: string) => void;
}

const BULK_START: RolesValues = { roles: [] };

export function PeoplePanel({ roles, catalog = [], canAdmin, onRolesChanged, onError }: PeoplePanelProps) {
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [selectedUser, setSelectedUser] = useState<AccessUser | null>(null);
  const detail = useRef<HTMLElement>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [roleOverride, setRoleOverride] = useState<{ userId: string; value: UserRoleSummary } | null>(null);
  /** Bumped when roles change outside a person's own form, so it starts again from what the server holds. */
  const [rolesVersion, setRolesVersion] = useState(0);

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
  const roleCreated = () => void onRolesChanged().catch(() => undefined);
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

  const bulk = useForm({
    formKey: formKey("access", "bulk-roles"),
    initial: BULK_START,
    rules: { roles: { label: "Roles to add", required: true, requiredMessage: "Choose at least one role to add." } },
    serverCodes: rolesServerCodes,
    afterSuccess: "reset",
    onSubmit: async (values: RolesValues) => {
      const ids = [...selectedIds];
      try {
        const current = await Promise.all(ids.map(async (id) => ({
          id,
          roles: await api.get<UserRoleSummary>(`/api/v1/access/users/${id}/roles`),
        })));
        await Promise.all(current.map(({ id, roles: currentRoles }) => api.put(
          `/api/v1/access/users/${id}/roles`,
          { roles: [...new Set([...currentRoles.roles, ...values.roles])] },
        )));
      } catch (error) {
        if (ids.length > 1) onError("Some assignments may have completed. Refresh the people list and check the selected roles.");
        throw error;
      }
      return ids;
    },
    onSuccess: (ids) => {
      toast({ message: `Roles added to ${ids.length} people`, tone: "ok" });
      const shown = selectedUser;
      if (!shown || !ids.includes(shown.id)) return;
      void api.get<UserRoleSummary>(`/api/v1/access/users/${shown.id}/roles`).then(
        (refreshed) => {
          setRoleOverride({ userId: shown.id, value: refreshed });
          setRolesVersion((version) => version + 1);
        },
        () => roleRequest.refresh(),
      );
    },
  });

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
          onClick={() => {
            setSelectedUser(user);
            revealDetail(detail.current);
          }}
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
          <Form form={bulk} className="access-bulk" aria-labelledby="access-bulk-title">
            <div className="access-bulk__head">
              <div>
                <h3 id="access-bulk-title">Add roles to {selectedIds.size} selected</h3>
                <p>Existing roles are kept.</p>
              </div>
              <SubmitButton size="sm">Add roles</SubmitButton>
            </div>
            <RolesField roles={assignableRoles} label="Roles to add" inline onRoleCreated={roleCreated} />
          </Form>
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

      <section ref={detail} className="access-detail-panel" aria-labelledby="access-person-detail-title">
        {selectedUser ? (
          <>
            <div className="access-section-head">
              <div>
                <h2 id="access-person-detail-title">{selectedUser.name}</h2>
                <p>{selectedUser.email}</p>
              </div>
              <StatusDot tone={selectedUser.enabled ? "ok" : "neutral"} label={selectedUser.enabled ? "Enabled" : "Disabled"} />
            </div>
            {canAdmin && userRoles && !roleRequest.error && !rolesLoading ? (
              <UserRolesForm
                key={`${selectedUser.id}:${rolesVersion}`}
                user={selectedUser}
                current={userRoles.roles}
                roles={assignableRoles}
                onSaved={(answer) => {
                  setRoleOverride({ userId: selectedUser.id, value: answer });
                  toast({ message: "Roles saved", tone: "ok" });
                }}
                onRoleCreated={roleCreated}
              />
            ) : (
              <div className="access-person-roles">
                <div className="access-subsection-head">
                  <div>
                    <h3>Assigned roles</h3>
                    <p>Direct roles assigned to this person.</p>
                  </div>
                </div>
                {roleRequest.error ? (
                  <p className="access-inline-error" role="alert">This person's roles could not be loaded. <Button size="sm" variant="ghost" onClick={roleRequest.refresh}>Try again</Button></p>
                ) : rolesLoading ? (
                  <div className="access-loading"><Spinner label="Loading roles" /></div>
                ) : userRoles ? (
                  <div className="access-role-options">{userRoles.roles.map((role) => <Badge key={role}>{roleTitle(role)}</Badge>)}</div>
                ) : (
                  <p className="access-muted">Role details are not available.</p>
                )}
              </div>
            )}
            <EffectiveAccess userRoles={userRoles} roles={roles} catalog={catalog} />
            {canAdmin ? <SignInActions key={selectedUser.id} user={selectedUser} /> : null}
          </>
        ) : (
          <EmptyState title="Select a person" body="Effective access and role assignments will appear here." />
        )}
      </section>
    </div>
  );
}

function UserRolesForm({ user, current, roles, onSaved, onRoleCreated }: {
  user: AccessUser;
  current: string[];
  roles: AccessRole[];
  onSaved: (answer: UserRoleSummary) => void;
  onRoleCreated: () => void;
}) {
  const form = useForm({
    formKey: formKey("access", "user-roles", user.id),
    initial: { roles: current },
    serverCodes: rolesServerCodes,
    onSubmit: (values: RolesValues) => api.put<UserRoleSummary>(`/api/v1/access/users/${user.id}/roles`, { roles: values.roles }),
    onSuccess: (answer) => {
      form.reset({ roles: answer.roles });
      onSaved(answer);
    },
  });
  return (
    <Form form={form} className="access-person-roles" aria-labelledby="access-person-roles-title">
      <div className="access-subsection-head">
        <div>
          <h3 id="access-person-roles-title">Assigned roles</h3>
          <p>Direct roles assigned to this person.</p>
        </div>
        <SubmitButton size="sm">Save roles</SubmitButton>
      </div>
      <RolesField roles={roles} label="Direct roles" onRoleCreated={onRoleCreated} />
    </Form>
  );
}

function EffectiveAccess({ userRoles, roles, catalog }: { userRoles: UserRoleSummary | null; roles: AccessRole[]; catalog: readonly PermissionCatalogItem[] }) {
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
                <th scope="row">{moduleLabel(permission.module)}</th>
                <td><PermissionCell id={permission.id} level={permission.level} catalog={catalog} /></td>
                <td>{permission.sources.length ? permission.sources.join(", ") : "A group the person is in"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
