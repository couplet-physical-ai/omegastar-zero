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
  SearchField,
  Select,
  Spinner,
  StatusDot,
  useToast,
} from "../../ui";
import type { SelectOption } from "../../ui";
import { useAsync } from "../../platform/useAsync";
import type { AccessGroup, AccessRole, AccessUser, UserRoleSummary } from "./state";

interface Items<T> {
  items: T[];
}

interface GroupNode extends AccessGroup {
  children: GroupNode[];
}

interface GroupsPanelProps {
  roles: AccessRole[];
  canAdmin: boolean;
  onError: (message: string) => void;
}

const EMPTY_GROUPS: AccessGroup[] = [];

export function GroupsPanel({ roles, canAdmin, onError }: GroupsPanelProps) {
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [memberQuery, setMemberQuery] = useState("");
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupParent, setGroupParent] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [roleDraft, setRoleDraft] = useState<{ groupId: string; roles: string[] } | null>(null);
  const [savingRoles, setSavingRoles] = useState(false);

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
  const draftRoles = selectedId && roleDraft?.groupId === selectedId ? roleDraft.roles : groupRoles?.roles ?? [];
  const assignableRoles = useMemo(
    () => roles.filter((role) => role.kind !== "permission").toSorted((a, b) => a.name.localeCompare(b.name)),
    [roles],
  );
  const search = memberQuery.trim();
  const matchKey = selectedId && search.length >= 2 ? `${selectedId}:${search}` : null;
  const matchRequest = useAsync(matchKey, () => api.get<Items<AccessUser>>("/api/v1/access/users", {
    search,
    max: 20,
  }));
  const matches = matchRequest.data?.items ?? [];
  const selectedGroup = groups.find((group) => group.id === selectedId) ?? null;
  const tree = useMemo(() => makeTree(groups), [groups]);

  function openGroupDialog(parentId = selectedId ?? "") {
    setGroupName("");
    setGroupParent(parentId);
    setGroupDialogOpen(true);
  }

  async function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingGroup(true);
    try {
      const created = await api.post<AccessGroup>("/api/v1/access/groups", {
        name: groupName.trim(),
        parent_id: groupParent || null,
      });
      setSelectedId(created.id);
      setGroupDialogOpen(false);
      groupRequest.refresh();
      toast({ message: "Group created", tone: "ok" });
    } catch {
      onError("The group could not be created.");
    } finally {
      setSavingGroup(false);
    }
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

  async function saveGroupRoles() {
    if (!selectedGroup) return;
    setSavingRoles(true);
    try {
      const answer = await api.put<UserRoleSummary>(`/api/v1/access/groups/${selectedGroup.id}/roles`, { roles: draftRoles });
      setRoleDraft({ groupId: selectedGroup.id, roles: answer.roles });
      groupRoleRequest.refresh();
      toast({ message: "Group roles saved", tone: "ok" });
    } catch {
      onError("Group roles could not be saved.");
    } finally {
      setSavingRoles(false);
    }
  }

  async function addMember(user: AccessUser) {
    if (!selectedGroup) return;
    try {
      await api.put(`/api/v1/access/groups/${selectedGroup.id}/members/${user.id}`);
      setMemberQuery("");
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

  const parentOptions: SelectOption[] = [
    { value: "", label: "Top level" },
    ...groups.map((group) => ({ value: group.id, label: group.path })),
  ];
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
            {tree.map((node) => <GroupBranch key={node.id} node={node} selectedId={selectedId} onSelect={setSelectedId} onAdd={openGroupDialog} canAdmin={canAdmin} />)}
          </ul>
        ) : (
          <EmptyState title="No groups yet" body="Create a group to organize people into teams or departments." action={canAdmin ? <Button variant="primary" onClick={() => openGroupDialog("")}>Create group</Button> : null} />
        )}
      </section>

      <section className="access-detail-panel" aria-labelledby="access-group-detail-title">
        {selectedGroup ? (
          <>
            <div className="access-section-head">
              <div>
                <h2 id="access-group-detail-title">{selectedGroup.name}</h2>
                <p className="access-group-path">{selectedGroup.path}</p>
              </div>
              {canAdmin ? <Button variant="danger" onClick={() => setDeleteDialogOpen(true)}>Delete group</Button> : null}
            </div>
            <section className="access-person-roles" aria-labelledby="access-group-roles-title">
              <div className="access-subsection-head">
                <div>
                  <h3 id="access-group-roles-title">Roles</h3>
                  <p>Every member holds the roles this group grants.</p>
                </div>
                {canAdmin ? <Button variant="primary" size="sm" busy={savingRoles} disabled={groupRoleRequest.loading || !groupRoles} onClick={() => void saveGroupRoles()}>Save roles</Button> : null}
              </div>
              {groupRoleRequest.error ? (
                <p className="access-inline-error" role="alert">This group's roles could not be loaded. <Button size="sm" variant="ghost" onClick={groupRoleRequest.refresh}>Try again</Button></p>
              ) : groupRoleRequest.loading && !groupRoles ? (
                <div className="access-loading"><Spinner label="Loading roles" /></div>
              ) : canAdmin ? (
                <div className="access-role-options">
                  {assignableRoles.map((role) => (
                    <Checkbox
                      key={role.name}
                      label={role.name}
                      checked={draftRoles.includes(role.name)}
                      onChange={(checked) => {
                        if (selectedGroup) setRoleDraft({ groupId: selectedGroup.id, roles: checked ? [...new Set([...draftRoles, role.name])] : draftRoles.filter((name) => name !== role.name) });
                      }}
                    />
                  ))}
                  {!assignableRoles.length ? <p className="access-muted">No assignable roles are available.</p> : null}
                </div>
              ) : groupRoles?.roles.length ? (
                <div className="access-role-options">{groupRoles.roles.map((role) => <Badge key={role}>{role}</Badge>)}</div>
              ) : (
                <p className="access-muted">This group grants no roles.</p>
              )}
            </section>
            <section className="access-group-members" aria-labelledby="access-group-members-title">
              <div className="access-subsection-head">
                <div>
                  <h3 id="access-group-members-title">Members</h3>
                  <p>{members.length} people in this group.</p>
                </div>
              </div>
              {canAdmin ? (
                <div className="access-member-search">
                  <SearchField value={memberQuery} onChange={setMemberQuery} placeholder="Search people to add" label="Search people to add" />
                  {matchRequest.loading ? <Spinner label="Searching people" size={14} /> : null}
                  {memberQuery.trim().length >= 2 && matches.length ? (
                    <ul className="access-member-results" aria-label="People to add">
                      {matches.filter((user) => !memberIds.has(user.id)).map((user) => (
                        <li key={user.id}>
                          <span><strong>{user.name}</strong><small>{user.email}</small></span>
                          <Button size="sm" onClick={() => void addMember(user)}>Add</Button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {matchRequest.error ? <p className="access-inline-error" role="alert">People could not be searched.</p> : null}
                  {search.length >= 2 && !matchRequest.loading && !matchRequest.error && !matches.length ? <p className="access-muted">No matching people.</p> : null}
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

      <Dialog
        open={groupDialogOpen}
        title="Add a group"
        onClose={() => setGroupDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setGroupDialogOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" form="access-group-form" busy={savingGroup}>Create group</Button>
          </>
        }
      >
        <form id="access-group-form" className="access-role-form" onSubmit={(event) => void createGroup(event)}>
          <Field label="Group name" hint="Use a short name with no / characters.">
            {(id) => <Input id={id} name="group-name" required maxLength={100} value={groupName} onChange={(event) => setGroupName(event.target.value)} />}
          </Field>
          <Field label="Parent group">
            {(id) => <Select id={id} name="group-parent" options={parentOptions} value={groupParent} onChange={setGroupParent} />}
          </Field>
        </form>
      </Dialog>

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
