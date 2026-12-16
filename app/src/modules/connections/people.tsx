import { Checkbox, PeoplePicker as PickPeople } from "../../ui";

export { lookupPerson, PersonChip, type PersonRef, photoPath, searchPeople, shortId } from "../../shared/people";

export interface GroupRef {
  id: string;
  name: string;
  path: string;
  parent_id?: string | null;
}

/** Picks approvers by searching the directory by name or email. */
export function PeoplePicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  return <PickPeople id={id} label="Find an approver" placeholder="Search people by name or email" value={value} onChange={onChange} />;
}

/** Picks groups from the identity groups (teams and departments). */
export function GroupPicker({
  groups,
  value,
  onChange,
}: {
  groups: GroupRef[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const choices = approverGroups(groups);
  if (!choices.length) return <p className="connections-muted">No groups yet.</p>;
  return (
    <div className="connections-group-options">
      {choices.map((group) => (
        <Checkbox
          key={group.id}
          label={group.path || group.name}
          checked={value.includes(group.id)}
          onChange={(checked) => onChange(checked ? [...value, group.id] : value.filter((item) => item !== group.id))}
        />
      ))}
    </div>
  );
}

/** Groups people can belong to: folders that only hold other groups, such as `/teams`, are left out. */
export function approverGroups(groups: GroupRef[]): GroupRef[] {
  const parents = new Set(groups.map((group) => group.parent_id).filter(Boolean));
  return groups.filter((group) => !parents.has(group.id));
}
