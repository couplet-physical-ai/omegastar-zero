/** People as other modules show and pick them: one directory lookup per id, search by name or email. */
import { useEffect, useState } from "react";

import { api } from "../api/client";
import { Avatar, IconButton, SearchField } from "../ui";

export interface PersonRef {
  id: string;
  name: string;
  email: string;
  photo_url: string;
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
    <span className="person-chip" title={person?.email ?? id}>
      <Avatar name={name} src={person ? person.photo_url : null} size={22} />
      <span>{name}</span>
    </span>
  );
}

/** Picks one person from the directory; shows the chosen one with a button to clear it. */
export function PersonInput({
  id,
  value,
  onChange,
  label = "Find a person",
  exclude,
}: {
  id?: string;
  value: string;
  onChange: (id: string) => void;
  label?: string;
  /** People not to offer, such as those already on a list. */
  exclude?: ReadonlySet<string>;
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
  if (value) {
    return (
      <span className="person-input__chosen">
        <PersonChip id={value} />
        <IconButton icon="close" size="sm" label="Clear" onClick={() => onChange("")} />
      </span>
    );
  }
  return (
    <div className="person-input">
      <SearchField id={id} value={query} onChange={setQuery} placeholder="Search by name or email" label={label} />
      {query.trim() && results.some((person) => !exclude?.has(person.id)) ? (
        <ul className="person-input__results" aria-label="Matching people">
          {results.filter((person) => !exclude?.has(person.id)).map((person) => (
            <li key={person.id}>
              <button
                type="button"
                onClick={() => {
                  onChange(person.id);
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
