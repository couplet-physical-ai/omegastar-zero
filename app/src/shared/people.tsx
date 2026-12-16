/** People as other modules show and pick them. The search, ranking and picker live in `ui/`. */
import { useEffect, useState } from "react";

import { Avatar, PeoplePicker } from "../ui";
import { type PersonRef, lookupPerson } from "../ui/peopleSearch";

export { lookupPerson, lookupPersonByEmail, photoPath, searchPeople, type PersonRef } from "../ui/peopleSearch";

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

/** Picks one person by id: the shared `PeoplePicker` holding one. */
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
  return <PeoplePicker id={id} label={label} multiple={false} value={value ? [value] : []} onChange={(next) => onChange(next.at(-1) ?? "")} exclude={exclude} />;
}
