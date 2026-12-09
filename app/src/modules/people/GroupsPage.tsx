import { useEffect, useMemo, useState, type FormEvent } from "react";

import { Button, Field, Input, Select, Textarea } from "../../ui";
import { useSession } from "../../shell/session";
import { canAdminPeople, canWritePeople } from "./access";
import { Loading, PageHeader, PeopleLink, PersonAvatar } from "./components";
import { peopleFromOrgChart } from "./org-chart";
import { peopleApi, type GroupMetadataUpdate, type GroupWrite } from "./people-api";
import type { Department, Person, Team } from "./types";

type Kind = "teams" | "departments";
type Group = Team | Department;

interface GroupForm {
  name: string;
  description: string;
  lead_id: string;
}

const EMPTY_FORM: GroupForm = { name: "", description: "", lead_id: "" };

export function GroupsPage({ kind }: { kind: Kind }) {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const canAdmin = canAdminPeople(me.permissions);
  const [groups, setGroups] = useState<Group[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [members, setMembers] = useState<Person[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<GroupForm>(EMPTY_FORM);
  const [memberToAdd, setMemberToAdd] = useState("");
  const [loading, setLoading] = useState(true);
  const [membersLoading, setMembersLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = groups.find((group) => group.id === selectedId) ?? null;
  const availablePeople = useMemo(() => people.filter((person) => !members.some((member) => member.id === person.id)), [people, members]);
  const title = kind === "teams" ? "Teams" : "Departments";

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      kind === "teams" ? peopleApi.listTeams() : peopleApi.listDepartments(),
      peopleApi.orgChart(),
    ]).then(
      ([groupPage, orgChart]) => {
        if (cancelled) return;
        setGroups(groupPage);
        setPeople(peopleFromOrgChart(orgChart));
        const selectedGroup = groupPage[0];
        setSelectedId(selectedGroup?.id ?? "");
        setDraft(selectedGroup ? { name: selectedGroup.name, description: selectedGroup.description ?? "", lead_id: selectedGroup.lead_id ?? "" } : EMPTY_FORM);
        setMembersLoading(Boolean(selectedGroup));
        setLoading(false);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setError(messageFor(reason, `${kind === "teams" ? "Teams" : "Departments"} could not be loaded.`));
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [kind]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void peopleApi.members(kind, selectedId).then(
      (result) => {
        if (cancelled) return;
        setMembers(result);
        setMembersLoading(false);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setMembers([]);
        setError(messageFor(reason, "Members could not be loaded."));
        setMembersLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [kind, selectedId]);

  const setField = (key: keyof GroupForm, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const startNew = () => {
    setSelectedId("");
    setDraft(EMPTY_FORM);
    setMembers([]);
    setMembersLoading(false);
    setError(null);
  };

  const selectGroup = (group: Group) => {
    setSelectedId(group.id);
    setDraft({ name: group.name, description: group.description ?? "", lead_id: group.lead_id ?? "" });
    setMembersLoading(true);
    setError(null);
  };

  const saveGroup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.name.trim()) {
      setError(`Enter a ${kind === "teams" ? "team" : "department"} name.`);
      return;
    }
    setSaving(true);
    setError(null);
    const input: GroupWrite = { name: draft.name.trim(), description: draft.description.trim(), lead_id: draft.lead_id || null };
    const metadata: GroupMetadataUpdate = { description: input.description, lead_id: input.lead_id };
    try {
      const saved = selected
        ? await peopleApi.updateGroup(kind, selected.id, metadata)
        : await peopleApi.createGroup(kind, input);
      setGroups((current) => selected
        ? current.map((group) => group.id === saved.id ? saved : group)
        : [...current, saved]);
      if (!selected) setMembersLoading(true);
      setSelectedId(saved.id);
    } catch (reason) {
      setError(messageFor(reason, `${title.slice(0, -1)} could not be saved.`));
    } finally {
      setSaving(false);
    }
  };

  const addMember = async () => {
    if (!selected || !memberToAdd) return;
    setError(null);
    try {
      await peopleApi.addMember(kind, selected.id, memberToAdd);
      const person = people.find((item) => item.id === memberToAdd);
      if (person) setMembers((current) => [...current, person]);
      setMemberToAdd("");
    } catch (reason) {
      setError(messageFor(reason, "This person could not be added."));
    }
  };

  const removeMember = async (person: Person) => {
    if (!selected) return;
    setError(null);
    try {
      await peopleApi.removeMember(kind, selected.id, person.id);
      setMembers((current) => current.filter((member) => member.id !== person.id));
    } catch (reason) {
      setError(messageFor(reason, `${person.name} could not be removed.`));
    }
  };

  const deleteGroup = async () => {
    if (!selected || !window.confirm(`Delete ${title.slice(0, -1).toLowerCase()} “${selected.name}”?`)) return;
    setError(null);
    try {
      await peopleApi.deleteGroup(kind, selected.id);
      setGroups((current) => current.filter((group) => group.id !== selected.id));
      setSelectedId("");
    } catch (reason) {
      setError(messageFor(reason, `${title.slice(0, -1)} could not be deleted.`));
    }
  };

  if (loading) return <Loading label={`Loading ${title.toLowerCase()}…`} />;

  return (
    <div className="people-content people-groups-content">
      <PageHeader
        title={title}
        description={canWrite ? `Manage ${title.toLowerCase()}, leads and members.` : `View ${title.toLowerCase()} and their members.`}
        action={canWrite ? <Button type="button" variant="primary" className="people-button people-button--primary" onClick={startNew}>Add {kind === "teams" ? "team" : "department"}</Button> : undefined}
      />
      {error ? <p className="people-inline-error" role="alert">{error}<button type="button" className="people-text-button" onClick={() => window.location.reload()}>Reload</button></p> : null}
      <div className="people-groups-layout">
        <nav className="people-group-list" aria-label={title}>
          {groups.length === 0 ? <p className="people-muted">No {title.toLowerCase()} yet.</p> : null}
          {groups.map((group) => <button key={group.id} type="button" className={group.id === selectedId ? "is-selected" : ""} aria-current={group.id === selectedId ? "true" : undefined} onClick={() => selectGroup(group)}><strong>{group.name}</strong><span>{group.lead_id ? `Lead: ${people.find((person) => person.id === group.lead_id)?.name ?? "Assigned"}` : "No lead"}</span></button>)}
        </nav>
        <div className="people-group-detail">
          {selected || canWrite ? (
            <form className="people-group-form" onSubmit={(event) => void saveGroup(event)}>
              <Field label={kind === "teams" ? "Team name" : "Department name"}><Input name="name" required readOnly={Boolean(selected) || !canWrite} value={draft.name} onChange={(event) => setField("name", event.target.value)} /></Field>
              <Field label="Description"><Textarea name="description" rows={2} readOnly={!canWrite} value={draft.description} onChange={(event) => setField("description", event.target.value)} /></Field>
              <Field label="Lead"><Select name="lead_id" disabled={!canWrite} value={draft.lead_id} onChange={(value) => setField("lead_id", value)} options={[{ value: "", label: "No lead" }, ...people.map((person) => ({ value: person.id, label: person.name }))]} /></Field>
              {canWrite || (selected && canAdmin) ? (
                <div className="people-form-actions people-group-actions">
                  {canWrite ? <Button className="people-button people-button--primary" variant="primary" type="submit" busy={saving}>{saving ? "Saving…" : selected ? "Save changes" : "Create"}</Button> : null}
                  {selected && canAdmin ? <Button variant="danger" className="people-text-button people-deactivate" type="button" onClick={() => void deleteGroup()}>Delete {kind === "teams" ? "team" : "department"}</Button> : null}
                </div>
              ) : null}
            </form>
          ) : <p className="people-muted">Choose a {kind === "teams" ? "team" : "department"} to view its details.</p>}
          {selected ? (
            <section className="people-members" aria-labelledby="members-title">
              <div className="people-section-title"><h2 id="members-title">Members</h2><span className="people-count">{members.length}</span></div>
              {canWrite ? (
                <div className="people-add-member">
                  <Field label="Add a person"><Select value={memberToAdd} onChange={setMemberToAdd} options={[{ value: "", label: "Choose a person" }, ...availablePeople.map((person) => ({ value: person.id, label: person.name }))]} /></Field>
                  <Button className="people-button people-button--secondary" type="button" onClick={() => void addMember()} disabled={!memberToAdd}>Add member</Button>
                </div>
              ) : null}
              {membersLoading ? <Loading label="Loading members…" /> : null}
              {!membersLoading && members.length === 0 ? <p className="people-muted">No members assigned.</p> : null}
              {!membersLoading && members.length > 0 ? <ul className="people-member-list">{members.map((person) => (
                <li key={person.id}><PeopleLink to={`/people/${person.id}`}><PersonAvatar id={person.id} name={person.name} size="small" /><span><strong>{person.name}</strong><small>{person.title || person.email}</small></span></PeopleLink>{canWrite ? <button className="people-text-button" type="button" aria-label={`Remove ${person.name} from ${selected.name}`} onClick={() => void removeMember(person)}>Remove</button> : null}</li>
              ))}</ul> : null}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
