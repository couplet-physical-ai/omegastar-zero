import { useEffect, useState } from "react";

import { api } from "../../api/client";
import { Avatar, Checkbox, IconButton, SearchField } from "../../ui";

export interface PersonRef {
  id: string;
  name: string;
  email: string;
  photo_url: string;
}

export interface GroupRef {
  id: string;
  name: string;
  path: string;
  parent_id?: string | null;
}

const PEOPLE = "/api/v1/people";
const people = new Map<string, Promise<PersonRef | null>>();

export function photoPath(id: string): string {
  return `${PEOPLE}/${encodeURIComponent(id)}/photo`;
}

function toRef(person: { id: string; name: string; email: string }): PersonRef {
  return { id: person.id, name: person.name, email: person.email, photo_url: photoPath(person.id) };
}

/** The person behind an id, asked once per page load; null when the directory does not know it. */
export function lookupPerson(id: string): Promise<PersonRef | null> {
  let found = people.get(id);
  if (!found) {
    found = api.get<PersonRef>(`${PEOPLE}/${encodeURIComponent(id)}`).then(toRef, () => null);
    people.set(id, found);
  }
  return found;
}

export async function searchPeople(query: string): Promise<PersonRef[]> {
  const page = await api.get<{ items: PersonRef[] }>(PEOPLE, { q: query, active: true, limit: 8 });
  return page.items.map(toRef);
}

export function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

/** The person as avatar and name; the email shows on hover. */
export function PersonChip({ id }: { id: string }) {
  const [person, setPerson] = useState<PersonRef | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void lookupPerson(id).then((found) => {
      if (live) setPerson(found);
    });
    return () => {
      live = false;
    };
  }, [id]);
  const name = person?.name ?? shortId(id);
  return (
    <span className="connections-person" title={person?.email ?? id}>
      <Avatar name={name} src={person ? person.photo_url : null} size={22} />
      <span>{name}</span>
    </span>
  );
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
