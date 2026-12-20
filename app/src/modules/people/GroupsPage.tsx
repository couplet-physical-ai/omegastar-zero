import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { Button, Field, Form, FormDialog, formKey, PersonSearch, PickerField, SubmitButton, TextAreaField, TextField, useForm } from "../../ui";
import type { PersonRef } from "../../ui/peopleSearch";
import { useSession } from "../../shell/session";
import { revealDetail } from "../access/reveal";
import { canAdminPeople, canWritePeople } from "./access";
import { Loading, PageHeader, PeopleLink, PersonAvatar } from "./components";
import { personCreator } from "./creators";
import { peopleFromOrgChart } from "./org-chart";
import { peopleApi } from "./people-api";
import { groupRules, groupServerCodes, type GroupValues } from "./rules";
import type { Department, Person, Team } from "./types";

type Kind = "teams" | "departments";
type Group = Team | Department;

const EMPTY_FORM: GroupValues = { name: "", description: "", lead_id: "" };

const valuesOf = (group: Group | null): GroupValues =>
  group ? { name: group.name, description: group.description ?? "", lead_id: group.lead_id ?? "" } : EMPTY_FORM;

/** What an empty Teams or Departments list says: what the group is for, and the next step for who can take it. */
export function emptyGroupsText(kind: Kind, canWrite: boolean): string {
  const what =
    kind === "teams"
      ? "No teams yet. A team groups people who work together, so you can share with all of them at once."
      : "No departments yet. Departments place people in the org chart and the directory filters.";
  return `${what} ${canWrite ? "Fill in the form to add the first one." : "Ask an admin to add one."}`;
}

export function GroupsPage({ kind }: { kind: Kind }) {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const canAdmin = canAdminPeople(me.permissions);
  const [groups, setGroups] = useState<Group[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [members, setMembers] = useState<Person[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(true);
  const [membersLoading, setMembersLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const selected = groups.find((group) => group.id === selectedId) ?? null;
  const memberIds = useMemo(() => new Set(members.map((member) => member.id)), [members]);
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

  // On a phone the form sits under the list: bring it into view after a pick (people.css stacks them at 640 px).
  const detail = useRef<HTMLDivElement>(null);
  const reveal = () => revealDetail(detail.current, { oneColumn: "(max-width: 640px)", heading: false });

  const startNew = () => {
    reveal();
    setSelectedId("");
    setMembers([]);
    setMembersLoading(false);
    setError(null);
  };

  const selectGroup = (group: Group) => {
    reveal();
    setSelectedId(group.id);
    setMembersLoading(true);
    setError(null);
  };

  const saved = (group: Group) => {
    setGroups((current) => current.some((item) => item.id === group.id)
      ? current.map((item) => item.id === group.id ? group : item)
      : [...current, group]);
    if (!selected) setMembersLoading(true);
    setSelectedId(group.id);
  };

  const addMember = async (person: PersonRef) => {
    if (!selected || memberIds.has(person.id)) return;
    setError(null);
    try {
      await peopleApi.addMember(kind, selected.id, person.id);
      const known = people.find((item) => item.id === person.id) ?? { id: person.id, name: person.name, email: person.email, title: person.title ?? null };
      setMembers((current) => [...current, known]);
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

  const groupDeleted = (id: string) => {
    setDeleting(false);
    setGroups((current) => current.filter((group) => group.id !== id));
    setSelectedId("");
  };

  if (loading) return <Loading label={`Loading ${title.toLowerCase()}…`} />;

  return (
    <div className="people-content people-groups-content">
      <PageHeader
        title={title}
        action={canWrite ? <Button type="button" variant="primary" className="people-button people-button--primary" onClick={startNew}>Add {kind === "teams" ? "team" : "department"}</Button> : undefined}
      />
      {error ? <p className="people-inline-error" role="alert">{error}<button type="button" className="people-text-button" onClick={() => window.location.reload()}>Reload</button></p> : null}
      <div className="people-groups-layout">
        <nav className="people-group-list" aria-label={title}>
          {groups.length === 0 ? <p className="people-muted">{emptyGroupsText(kind, canWrite)}</p> : null}
          {groups.map((group) => <button key={group.id} type="button" className={group.id === selectedId ? "is-selected" : ""} aria-current={group.id === selectedId ? "true" : undefined} onClick={() => selectGroup(group)}><strong>{group.name}</strong><span>{group.lead_id ? `Lead: ${people.find((person) => person.id === group.lead_id)?.name ?? "Assigned"}` : "No lead"}</span></button>)}
        </nav>
        <div ref={detail} className="people-group-detail">
          {selected || canWrite ? (
            <GroupForm
              key={selected?.id ?? "new"}
              kind={kind}
              group={selected}
              canWrite={canWrite}
              onSaved={saved}
              deleteAction={selected && canAdmin ? <Button variant="danger" className="people-text-button people-deactivate" type="button" onClick={() => setDeleting(true)}>Delete {kind === "teams" ? "team" : "department"}</Button> : null}
            />
          ) : <p className="people-muted">Choose a {kind === "teams" ? "team" : "department"} to view its details.</p>}
          {selected ? (
            <section className="people-members" aria-labelledby="members-title">
              <div className="people-section-title"><h2 id="members-title">Members</h2><span className="people-count">{members.length}</span></div>
              {canWrite ? (
                <div className="people-add-member">
                  <Field label="Add a person" required={false}>{(id) => <PersonSearch id={id} label="Add a person" placeholder="Search by name or email" exclude={memberIds} onPick={(person) => void addMember(person)} />}</Field>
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
      {deleting && selected ? <DeleteGroupDialog kind={kind} group={selected} onClose={() => setDeleting(false)} onDeleted={() => groupDeleted(selected.id)} /> : null}
    </div>
  );
}

function GroupForm({ kind, group, canWrite, onSaved, deleteAction }: { kind: Kind; group: Group | null; canWrite: boolean; onSaved: (group: Group) => void; deleteAction: ReactNode }) {
  const noun = kind === "teams" ? "team" : "department";
  const form = useForm({
    formKey: canWrite ? formKey("people", kind, group?.id ?? "new") : null,
    initial: valuesOf(group),
    rules: groupRules,
    serverCodes: groupServerCodes,
    onSubmit: (values: GroupValues) => {
      const description = values.description.trim();
      const lead_id = values.lead_id || null;
      return group
        ? peopleApi.updateGroup(kind, group.id, { description, lead_id })
        : peopleApi.createGroup(kind, { name: values.name.trim(), description, lead_id });
    },
    onSuccess: onSaved,
  });
  return (
    <Form form={form} className="people-group-form" aria-label={group ? group.name : `New ${noun}`}>
      <TextField name="name" label={kind === "teams" ? "Team name" : "Department name"} readOnly={Boolean(group) || !canWrite} autoComplete="off" />
      <TextAreaField name="description" label="Description" rows={2} disabled={!canWrite} />
      <PickerField name="lead_id" label="Lead" multiple={false} disabled={!canWrite} emptyLabel="No lead" create={personCreator} />
      {canWrite || deleteAction ? (
        <div className="people-form-actions people-group-actions">
          {canWrite ? <SubmitButton className="people-button people-button--primary">{form.submitting ? "Saving…" : group ? "Save changes" : "Create"}</SubmitButton> : null}
          {deleteAction}
        </div>
      ) : null}
    </Form>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

/** Asks in the app's own dialog before deleting a team or department; a refusal shows in the dialog. */
function DeleteGroupDialog({ kind, group, onClose, onDeleted }: { kind: Kind; group: Group; onClose: () => void; onDeleted: () => void }) {
  const noun = kind === "teams" ? "team" : "department";
  const form = useForm({ formKey: null, initial: {}, onSubmit: () => peopleApi.deleteGroup(kind, group.id), onSuccess: onDeleted });
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete ${noun} “${group.name}”?`}
      description="The people in it stay in the directory."
      submit={`Delete ${noun}`}
      onClose={onClose}
    />
  );
}
