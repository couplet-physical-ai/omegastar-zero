import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { Avatar, Button, Drawer, IconButton, Input, SearchField, Select } from "../../ui";
import { LEVEL_LABELS, withGroup, withMember } from "./access";
import { docsApi } from "./api";
import { errorMessage, LoadingState } from "./shared";
import type { AccessLevel, PersonRef, Space, SpaceAccess } from "./types";

const LEVELS = (["read", "write"] as const).map((value) => ({ value, label: LEVEL_LABELS[value] }));

const photo = (id: string) => `/api/v1/people/${encodeURIComponent(id)}/photo`;

function LevelSelect({ value, label, onChange }: { value: AccessLevel; label: string; onChange: (level: AccessLevel) => void }) {
  return <Select aria-label={label} value={value} onChange={(next) => onChange(next === "read" ? "read" : "write")} options={LEVELS} />;
}

/** Finds people in the directory by name or email and adds the one picked. */
function PersonSearch({ onPick, exclude }: { onPick: (person: PersonRef) => void; exclude: ReadonlySet<string> }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<PersonRef[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (!q) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      api.get<{ items: PersonRef[] }>("/api/v1/people", { q, active: true, limit: 8 }).then(
        (page) => live && setFound(page.items),
        () => live && setFound([]),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);
  const shown = query.trim() ? found.filter((person) => !exclude.has(person.id)) : [];
  return (
    <div className="docs-access__search">
      <SearchField value={query} onChange={setQuery} placeholder="Add a person by name or email" label="Add a person" />
      {shown.length ? (
        <ul className="docs-access__results" role="listbox" aria-label="People found">
          {shown.map((person) => (
            <li key={person.id}>
              <button type="button" role="option" aria-selected={false} onClick={() => { onPick(person); setQuery(""); }}>
                <Avatar name={person.name || person.email} src={photo(person.id)} size={22} />
                <span>{person.name || person.email}</span>
                <small>{person.email}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Adds a group: a role picked from Access, or typed when the role list is not available to this person. */
function GroupAdd({ onAdd, exclude }: { onAdd: (key: string) => void; exclude: ReadonlySet<string> }) {
  const [roles, setRoles] = useState<string[] | null>(null);
  const [typed, setTyped] = useState("");
  useEffect(() => {
    let live = true;
    api.get<{ items: { name: string; kind: string }[] }>("/api/v1/access/roles").then(
      (page) => live && setRoles(page.items.filter((role) => role.kind !== "permission").map((role) => role.name)),
      () => live && setRoles([]),
    );
    return () => {
      live = false;
    };
  }, []);
  if (roles === null) return null;
  const choices = roles.filter((role) => !exclude.has(role));
  if (roles.length) {
    return (
      <Select
        aria-label="Add a group"
        value=""
        onChange={(role) => role && onAdd(role)}
        options={[{ value: "", label: choices.length ? "Add a group…" : "Every group is listed" }, ...choices.map((role) => ({ value: role, label: role }))]}
      />
    );
  }
  return (
    <form className="docs-access__typed" onSubmit={(event) => { event.preventDefault(); onAdd(typed); setTyped(""); }}>
      <Input aria-label="Group name" value={typed} placeholder="Role name, such as engineer" onChange={(event) => setTyped(event.target.value)} />
      <Button type="submit" disabled={!typed.trim()}>Add</Button>
    </form>
  );
}

export function SpaceAccessDialog({ space, onClose, onSaved }: { space: Space; onClose: () => void; onSaved: (access: SpaceAccess) => void }) {
  const [access, setAccess] = useState<SpaceAccess | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    docsApi.access(space.key).then(
      (loaded) => live && setAccess(loaded),
      (failure: unknown) => live && setLoadError(errorMessage(failure)),
    );
    return () => {
      live = false;
    };
  }, [space.key]);

  const save = async () => {
    if (!access) return;
    setBusy(true);
    setError("");
    try {
      await docsApi.setAccess(space.key, access);
      onSaved(access);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const members = access?.visibility === "members";
  return (
    <Drawer
      open
      onClose={onClose}
      title={`Access to ${space.name}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!access} onClick={() => void save()}>Save access</Button></>}
    >
      {loadError ? <p className="docs-message docs-message--error" role="alert">{loadError}</p> : !access ? <LoadingState label="Loading access" /> : (
        <div className="docs-access">
          <fieldset className="docs-access__visibility">
            <legend>Who can open this space</legend>
            <label><input type="radio" name="visibility" checked={!members} onChange={() => setAccess({ ...access, visibility: "everyone" })} /><span><strong>Everyone with Docs</strong><small>Anyone who can write in Docs can also edit here.</small></span></label>
            <label><input type="radio" name="visibility" checked={members} onChange={() => setAccess({ ...access, visibility: "members" })} /><span><strong>Only the people and groups below</strong><small>Each one either reads or also edits.</small></span></label>
          </fieldset>
          {members ? (
            <>
              <section className="docs-access__section" aria-label="People">
                <h3>People</h3>
                {access.members.length ? (
                  <ul className="docs-access__list">
                    {access.members.map((member) => {
                      const name = member.person?.name || member.person?.email || "Someone not in People";
                      return (
                        <li key={member.person_id}>
                          <Avatar name={name} src={member.person ? photo(member.person_id) : null} size={24} />
                          <span className="docs-access__who"><span>{name}</span>{member.person?.email ? <small>{member.person.email}</small> : null}</span>
                          <LevelSelect value={member.level} label={`${name} access`} onChange={(level) => setAccess(withMember(access, { ...member, level }))} />
                          <IconButton icon="close" size="sm" label={`Remove ${name}`} onClick={() => setAccess({ ...access, members: access.members.filter((entry) => entry.person_id !== member.person_id) })} />
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className="docs-help">Nobody is listed yet.</p>}
                <PersonSearch exclude={new Set(access.members.map((member) => member.person_id))} onPick={(person) => setAccess(withMember(access, { person_id: person.id, level: "write", person }))} />
              </section>
              <section className="docs-access__section" aria-label="Groups">
                <h3>Groups</h3>
                {access.groups.length ? (
                  <ul className="docs-access__list">
                    {access.groups.map((group) => (
                      <li key={group.key}>
                        <span className="docs-access__who"><span>{group.key}</span><small>Everyone with this role</small></span>
                        <LevelSelect value={group.level} label={`${group.key} access`} onChange={(level) => setAccess(withGroup(access, group.key, level))} />
                        <IconButton icon="close" size="sm" label={`Remove ${group.key}`} onClick={() => setAccess({ ...access, groups: access.groups.filter((entry) => entry.key !== group.key) })} />
                      </li>
                    ))}
                  </ul>
                ) : <p className="docs-help">No groups yet.</p>}
                <GroupAdd exclude={new Set(access.groups.map((group) => group.key))} onAdd={(key) => setAccess(withGroup(access, key, "write"))} />
              </section>
            </>
          ) : null}
          <p className="docs-help">The space's creator and Docs admins can always open and edit it.</p>
          {error ? <p className="docs-message docs-message--error" role="alert">{error}</p> : null}
        </div>
      )}
    </Drawer>
  );
}
