import { useEffect, useState } from "react";

import { Avatar, Checkbox, IconButton, SearchField } from "../../ui";
import { PersonChip, type PersonRef, searchPeople } from "../../shared/people";

export { lookupPerson, PersonChip, type PersonRef, photoPath, searchPeople, shortId } from "../../shared/people";

export interface GroupRef {
  id: string;
  name: string;
  path: string;
  parent_id?: string | null;
}

/** Picks people by searching the directory by name or email. */
export function PeoplePicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PersonRef[]>([]);
  useEffect(() => {
    const text = query.trim();
    let live = true;
    const timer = window.setTimeout(() => {
      const found = text ? searchPeople(text) : Promise.resolve([]);
      void found.then(
        (items) => live && setResults(items),
        () => live && setResults([]),
      );
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  const choices = results.filter((person) => !value.includes(person.id));
  return (
    <div className="connections-picker">
      {value.length ? (
        <ul className="connections-picked" aria-label="Chosen approvers">
          {value.map((personId) => (
            <li key={personId}>
              <PersonChip id={personId} />
              <IconButton icon="close" label="Remove approver" size="sm" onClick={() => onChange(value.filter((item) => item !== personId))} />
            </li>
          ))}
        </ul>
      ) : null}
      <SearchField id={id} value={query} onChange={setQuery} placeholder="Search people by name or email" label="Find an approver" />
      {choices.length ? (
        <ul className="connections-picker-results" aria-label="Matching people">
          {choices.map((person) => (
            <li key={person.id}>
              <button
                type="button"
                onClick={() => {
                  onChange([...value, person.id]);
                  setQuery("");
                }}
              >
                <Avatar name={person.name} src={person.photo_url} size={22} />
                <span>{person.name}</span>
                <small>{person.email}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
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
