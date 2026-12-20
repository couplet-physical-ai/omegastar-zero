import { useMemo, useRef, useState } from "react";

import { api } from "../../api/client";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Form,
  formKey,
  PersonSearch,
  Spinner,
  StatusDot,
  SubmitButton,
  useForm,
  useToast,
} from "../../ui";
import { useAsync } from "../../platform/useAsync";
import { NewGroupDialog } from "./creators";
import { revealDetail } from "./reveal";
import { RolesField } from "./RolesField";
import { rolesServerCodes, type RolesValues } from "./rules";
import type { AccessGroup, AccessRole, AccessUser, UserRoleSummary } from "./state";
import { searchAccessUsers } from "./users";

interface Items<T> {
  items: T[];
}

interface GroupNode extends AccessGroup {
  children: GroupNode[];
}

interface GroupsPanelProps {
  roles: AccessRole[];
  canAdmin: boolean;
  onRolesChanged: () => Promise<void>;
  onError: (message: string) => void;
}

const EMPTY_GROUPS: AccessGroup[] = [];

export function GroupsPanel({ roles, canAdmin, onRolesChanged, onError }: GroupsPanelProps) {
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** The parent of the group being added, "" for the top level; null while the dialog is closed. */
  const [newParent, setNewParent] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const groupRequest = useAsync("groups", () => api.get<Items<AccessGroup>>("/api/v1/access/groups"));
  const groups = groupRequest.data?.items ?? EMPTY_GROUPS;
  const memberRequest = useAsync(selectedId, () => api.get<Items<AccessUser>>(
    `/api/v1/access/groups/${selectedId ?? ""}/members`,
  ));
  const members = memberRequest.data?.items ?? [];
  const groupRoleRequest = useAsync(selectedId ? `roles:${selectedId}` : null, () => api.get<UserRoleSummary>(
    `/api/v1/access/groups/${selectedId ?? ""}/roles`,
  ));
  const groupRoles = groupRoleRequest.data;
  const assignableRoles = useMemo(
    () => roles.filter((role) => role.kind !== "permission").toSorted((a, b) => a.name.localeCompare(b.name)),
    [roles],
  );
  const selectedGroup = groups.find((group) => group.id === selectedId) ?? null;
  const detail = useRef<HTMLElement>(null);
  const pick = (id: string) => {
    setSelectedId(id);
    revealDetail(detail.current);
  };
  const tree = useMemo(() => makeTree(groups), [groups]);

  function openGroupDialog(parentId = selectedId ?? "") {
    setNewParent(parentId);
  }

  function groupCreated(id: string) {
    setNewParent(null);
    setSelectedId(id);
    revealDetail(detail.current);
    groupRequest.refresh();
    toast({ message: "Group created", tone: "ok" });
  }

  async function deleteGroup() {
    if (!selectedGroup) return;
    setDeletingGroup(true);
    try {
      await api.del(`/api/v1/access/groups/${selectedGroup.id}`);
      setDeleteDialogOpen(false);
      setSelectedId(null);
      groupRequest.refresh();
      toast({ message: "Group deleted", tone: "ok" });
    } catch {
      onError("The group could not be deleted.");
    } finally {
      setDeletingGroup(false);
    }
  }

  async function addMember(user: Pick<AccessUser, "id">) {
    if (!selectedGroup) return;
    try {
      await api.put(`/api/v1/access/groups/${selectedGroup.id}/members/${user.id}`);
      memberRequest.refresh();
      toast({ message: "Person added to group", tone: "ok" });
    } catch {
      onError("The person could not be added to this group.");
    }
  }

  async function removeMember(user: AccessUser) {
    if (!selectedGroup) return;
    try {
      await api.del(`/api/v1/access/groups/${selectedGroup.id}/members/${user.id}`);
      memberRequest.refresh();
      toast({ message: "Person removed from group", tone: "ok" });
    } catch {
      onError("The person could not be removed from this group.");
    }
  }

  const memberIds = new Set(members.map((member) => member.id));

  return (
    <div className="access-groups-layout">
      <section className="access-list-panel" aria-labelledby="access-groups-title">
        <div className="access-section-head">
          <div>
            <h2 id="access-groups-title">Groups</h2>
            <p>Teams and departments, arranged by path.</p>
          </div>
          {canAdmin ? <Button variant="primary" onClick={() => openGroupDialog()}>Add group</Button> : null}
        </div>
        {groupRequest.error ? (
          <EmptyState title="Groups could not be loaded" body="Try again to reload the group list." action={<Button onClick={groupRequest.refresh}>Try again</Button>} />
        ) : groupRequest.loading ? (
          <div className="access-loading"><Spinner label="Loading groups" /></div>
        ) : tree.length ? (
          <ul className="access-group-tree" aria-label="Groups">
            {tree.map((node) => <GroupBranch key={node.id} node={node} selectedId={selectedId} onSelect={pick} onAdd={openGroupDialog} canAdmin={canAdmin} />)}
          </ul>
        ) : (
          <EmptyState title="No groups yet" body="Create a group to organize people into teams or departments." action={canAdmin ? <Button variant="primary" onClick={() => openGroupDialog("")}>Create group</Button> : null} />
        )}
      </section>

      <section ref={detail} className="access-detail-panel" aria-labelledby="access-group-detail-title">
        {selectedGroup ? (
          <>
            <div className="access-section-head">
              <div>
                <h2 id="access-group-detail-title">{selectedGroup.name}</h2>
                <p className="access-group-path">{selectedGroup.path}</p>
              </div>
              {canAdmin ? <Button variant="danger" onClick={() => setDeleteDialogOpen(true)}>Delete group</Button> : null}
            </div>
            {canAdmin && groupRoles && !groupRoleRequest.error ? (
              <GroupRolesForm
                key={selectedGroup.id}
                group={selectedGroup}
                current={groupRoles.roles}
                roles={assignableRoles}
                onSaved={() => {
                  groupRoleRequest.refresh();
                  toast({ message: "Group roles saved", tone: "ok" });
                }}
                onRoleCreated={() => void onRolesChanged().catch(() => undefined)}
              />
            ) : (
              <section className="access-person-roles" aria-labelledby="access-group-roles-title">
                <div className="access-subsection-head">
                  <div>
                    <h3 id="access-group-roles-title">Roles</h3>
                    <p>Every member holds the roles this group grants.</p>
                  </div>
                </div>
                {groupRoleRequest.error ? (
                  <p className="access-inline-error" role="alert">This group's roles could not be loaded. <Button size="sm" variant="ghost" onClick={groupRoleRequest.refresh}>Try again</Button></p>
                ) : groupRoleRequest.loading && !groupRoles ? (
                  <div className="access-loading"><Spinner label="Loading roles" /></div>
                ) : groupRoles?.roles.length ? (
                  <div className="access-role-options">{groupRoles.roles.map((role) => <Badge key={role}>{role}</Badge>)}</div>
                ) : (
                  <p className="access-muted">This group grants no roles.</p>
                )}
              </section>
            )}
            <section className="access-group-members" aria-labelledby="access-group-members-title">
              <div className="access-subsection-head">
                <div>
                  <h3 id="access-group-members-title">Members</h3>
                  <p>{members.length === 1 ? "1 person" : `${members.length} people`} in this group.</p>
                </div>
              </div>
              {canAdmin ? (
                <div className="access-member-search">
                  <PersonSearch label="Search people to add" placeholder="Search people to add" source={searchAccessUsers} exclude={memberIds} onPick={(person) => void addMember(person)} />
                </div>
              ) : null}
              {memberRequest.error ? (
                <p className="access-inline-error" role="alert">Group members could not be loaded. <Button size="sm" variant="ghost" onClick={memberRequest.refresh}>Try again</Button></p>
              ) : memberRequest.loading ? (
                <div className="access-loading"><Spinner label="Loading members" /></div>
              ) : members.length ? (
                <ul className="access-member-list">
                  {members.map((user) => (
                    <li key={user.id}>
                      <span className="access-member-list__person"><strong>{user.name}</strong><small>{user.email}</small></span>
                      <StatusDot tone={user.enabled ? "ok" : "neutral"} label={user.enabled ? "Enabled" : "Disabled"} />
                      {canAdmin ? <Button size="sm" variant="ghost" onClick={() => void removeMember(user)}>Remove</Button> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState title="No members" body="Add people to make this group useful." />
              )}
            </section>
          </>
        ) : (
          <EmptyState title="Select a group" body="Group members and paths will appear here." />
        )}
      </section>

      {newParent !== null ? (
        <NewGroupDialog
          initialText=""
          parentId={newParent}
          groups={groups}
          createParent
          onCreated={(group) => groupCreated(group.value)}
          onClose={() => setNewParent(null)}
        />
      ) : null}

      <Dialog
        open={deleteDialogOpen}
        title={`Delete ${selectedGroup?.name ?? "group"}?`}
        onClose={() => setDeleteDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>Keep group</Button>
            <Button variant="danger" busy={deletingGroup} onClick={() => void deleteGroup()}>Delete group</Button>
          </>
        }
      >
        <p>This also deletes subgroups under {selectedGroup?.path ?? "this group"}.</p>
      </Dialog>
    </div>
  );
}

function GroupRolesForm({ group, current, roles, onSaved, onRoleCreated }: {
  group: AccessGroup;
  current: string[];
  roles: AccessRole[];
  onSaved: () => void;
  onRoleCreated: () => void;
}) {
  const form = useForm({
    formKey: formKey("access", "group-roles", group.id),
    initial: { roles: current },
    serverCodes: rolesServerCodes,
    onSubmit: (values: RolesValues) => api.put<UserRoleSummary>(`/api/v1/access/groups/${group.id}/roles`, { roles: values.roles }),
    onSuccess: (answer) => {
      form.reset({ roles: answer.roles });
      onSaved();
    },
  });
  return (
    <Form form={form} className="access-person-roles" aria-labelledby="access-group-roles-title">
      <div className="access-subsection-head">
        <div>
          <h3 id="access-group-roles-title">Roles</h3>
          <p>Every member holds the roles this group grants.</p>
        </div>
        <SubmitButton size="sm">Save roles</SubmitButton>
      </div>
      <RolesField roles={roles} label="Granted roles" onRoleCreated={onRoleCreated} />
    </Form>
  );
}

function GroupBranch({
  node,
  selectedId,
  onSelect,
  onAdd,
  canAdmin,
}: {
  node: GroupNode;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAdd: (id: string) => void;
  canAdmin: boolean;
}) {
  return (
    <li>
      <div className="access-group-branch-row">
        <button
          type="button"
          className="access-group-item"
          aria-current={selectedId === node.id ? "true" : undefined}
          onClick={() => onSelect(node.id)}
        >
          <span className="access-group-caret" aria-hidden="true">{node.children.length ? "⌄" : "·"}</span>
          <span>{node.name}</span>
        </button>
        {canAdmin ? <Button size="sm" variant="ghost" onClick={() => onAdd(node.id)}>Add subgroup</Button> : null}
      </div>
      {node.children.length ? (
        <ul>
          {node.children.map((child) => <GroupBranch key={child.id} node={child} selectedId={selectedId} onSelect={onSelect} onAdd={onAdd} canAdmin={canAdmin} />)}
        </ul>
      ) : null}
    </li>
  );
}

function makeTree(groups: readonly AccessGroup[]): GroupNode[] {
  const nodes = new Map(groups.map((group) => [group.id, { ...group, children: [] as GroupNode[] }]));
  const roots: GroupNode[] = [];
  for (const group of groups) {
    const node = nodes.get(group.id);
    if (!node) continue;
    const parent = group.parent_id ? nodes.get(group.parent_id) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const rootOrder = new Map([["/teams", 0], ["/departments", 1]]);
  const sort = (items: GroupNode[], isRoot = false): GroupNode[] => items
    .toSorted((a, b) => {
      if (isRoot) {
        const order = (rootOrder.get(a.path) ?? 2) - (rootOrder.get(b.path) ?? 2);
        if (order) return order;
      }
      return a.path.localeCompare(b.path);
    })
    .map((item) => ({ ...item, children: sort(item.children) }));
  return sort(roots, true);
}
