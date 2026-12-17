import { Checkbox, type FieldBinding, fieldAria } from "../../ui";

export { lookupPerson, PersonChip, type PersonRef, photoPath, searchPeople, shortId } from "../../shared/people";

export interface GroupRef {
  id: string;
  name: string;
  path: string;
  parent_id?: string | null;
}

/**
 * Picks groups from the identity groups (teams and departments), as the checkboxes of a `FieldGroup`.
 * The first checkbox takes the field's id and aria, so the focus lands there when the group has an error.
 */
export function GroupPicker({ groups, field }: { groups: GroupRef[]; field: FieldBinding }) {
  const choices = approverGroups(groups);
  if (!choices.length) return <p className="connections-muted">No groups yet.</p>;
  const value = Array.isArray(field.value) ? (field.value as string[]) : [];
  return (
    <div className="connections-group-options">
      {choices.map((group, index) => (
        <Checkbox
          key={group.id}
          label={group.path || group.name}
          checked={value.includes(group.id)}
          onChange={(checked) => field.onChange(checked ? [...value, group.id] : value.filter((item) => item !== group.id))}
          {...(index === 0 ? { id: field.id, ...fieldAria(field) } : {})}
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
