import { useEffect, useState, type FormEvent } from "react";

import { Button, Field, Input, PeoplePicker, Select } from "../../ui";
import { useSession } from "../../shell/session";
import { canWritePeople } from "./access";
import { InviteOptionsFields, InviteShare } from "./access-ui";
import { ErrorState, Loading, PageHeader, PeopleLink } from "./components";
import { peopleApi, type CreatedPerson, type NewPerson } from "./people-api";
import type { Department, Team } from "./types";

type FirstSignIn = "invite" | "password";

interface AddPersonForm {
  name: string;
  email: string;
  title: string;
  departmentId: string;
  teamId: string;
  managerId: string;
  role: string;
}

const EMPTY_FORM: AddPersonForm = {
  name: "",
  email: "",
  title: "",
  departmentId: "",
  teamId: "",
  managerId: "",
  role: "member",
};

export function AdminPage() {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const [form, setForm] = useState<AddPersonForm>(EMPTY_FORM);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [firstSignIn, setFirstSignIn] = useState<FirstSignIn>("invite");
  const [inviteDays, setInviteDays] = useState(7);
  const [emailEditable, setEmailEditable] = useState(false);
  const [temporaryPassword, setTemporaryPassword] = useState<string | null>(null);
  const [createdPerson, setCreatedPerson] = useState<CreatedPerson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      peopleApi.listTeams(),
      peopleApi.listDepartments(),
    ]).then(
      ([teamPage, departmentPage]) => {
        if (cancelled) return;
        setTeams(teamPage);
        setDepartments(departmentPage);
        setLoading(false);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setError(messageFor(reason, "Form options could not be loaded."));
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, []);

  const setField = (key: keyof AddPersonForm, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const addPerson = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = form.name.trim();
    const email = form.email.trim();
    if (!name || !email) {
      setError("Enter a name and email address.");
      return;
    }
    setSaving(true);
    setError(null);
    setCreatedPerson(null);
    setTemporaryPassword(null);
    setCopied(false);
    const password = firstSignIn === "password" ? createTemporaryPassword() : undefined;
    const department = departments.find((item) => item.id === form.departmentId);
    const newPerson: NewPerson = {
      name,
      email,
      title: form.title.trim(),
      ...(department ? { department: department.name } : {}),
      roles: [form.role],
      team_ids: form.teamId ? [form.teamId] : [],
      manager_id: form.managerId || null,
      ...(password ? { password } : { invite: { expires_in_days: inviteDays, email_editable: emailEditable } }),
    };
    try {
      const created = await peopleApi.create(newPerson);
      setCreatedPerson(created);
      setTemporaryPassword(password ?? null);
      setForm(EMPTY_FORM);
    } catch (reason) {
      setError(messageFor(reason, "This person could not be added."));
    } finally {
      setSaving(false);
    }
  };

  const copyPassword = async () => {
    if (!temporaryPassword) return;
    try {
      await navigator.clipboard.writeText(temporaryPassword);
      setCopied(true);
    } catch {
      setError("The password could not be copied. Select it and copy it manually.");
    }
  };

  if (!canWrite) return (
    <div className="people-content people-admin-content">
      <PageHeader crumb title="Add person" action={<PeopleLink to="/people" className="ui-btn people-button people-button--secondary">Cancel</PeopleLink>} />
      <p className="people-muted" role="status">People write permission is required to add a person.</p>
    </div>
  );
  if (loading) return <Loading label="Loading form options…" />;
  if (error && teams.length === 0 && departments.length === 0) return <ErrorState error={error} retry={() => window.location.reload()} />;

  return (
    <div className="people-content people-admin-content">
      <PageHeader crumb title="Add person" action={<PeopleLink to="/people" className="ui-btn people-button people-button--secondary">Cancel</PeopleLink>} />
      {createdPerson ? (
        <section className="people-created" aria-labelledby="created-title">
          <h2 id="created-title">{createdPerson.name} was added</h2>
          <p><PeopleLink to={`/people/${createdPerson.id}`}>Open profile</PeopleLink> · {createdPerson.email}</p>
          {createdPerson.invite_link ? <InviteShare name={createdPerson.name} invite={createdPerson.invite_link} /> : null}
          {temporaryPassword ? (
            <div className="people-password-share">
              <div><strong>Password</strong><p>Share this with {createdPerson.name}. They can sign in with it right away.</p></div>
              <code>{temporaryPassword}</code>
              <Button className="people-button people-button--secondary" type="button" onClick={() => void copyPassword()}>{copied ? "Copied" : "Copy password"}</Button>
            </div>
          ) : null}
        </section>
      ) : null}
      <form className="people-form people-admin-form" onSubmit={(event) => void addPerson(event)}>
        <fieldset>
          <legend>Person details</legend>
          <Field label={<>Name <em>Required</em></>}><Input autoComplete="name" name="name" required value={form.name} onChange={(event) => setField("name", event.target.value)} /></Field>
          <Field label={<>Email <em>Required</em></>}><Input autoComplete="email" type="email" name="email" required value={form.email} onChange={(event) => setField("email", event.target.value)} /></Field>
          <Field label="Job title"><Input name="title" value={form.title} onChange={(event) => setField("title", event.target.value)} /></Field>
          <Field label="Department"><Select name="department" value={form.departmentId} onChange={(value) => setField("departmentId", value)} options={[{ value: "", label: "No department" }, ...departments.map((item) => ({ value: item.id, label: item.name }))]} /></Field>
          <Field label="Team"><Select name="team" value={form.teamId} onChange={(value) => setField("teamId", value)} options={[{ value: "", label: "No team" }, ...teams.map((item) => ({ value: item.id, label: item.name }))]} /></Field>
          <Field label="Manager">{(id) => <PeoplePicker id={id} label="Manager" multiple={false} value={form.managerId ? [form.managerId] : []} onChange={(next) => setField("managerId", next[0] ?? "")} />}</Field>
          <Field label="Role"><Select name="role" value={form.role} onChange={(value) => setField("role", value)} options={[{ value: "member", label: "Member" }, { value: "guest", label: "Guest" }, { value: "admin", label: "Admin" }]} /></Field>
          <Field label="First sign-in">
            <Select
              name="first_sign_in"
              value={firstSignIn}
              onChange={(value) => setFirstSignIn(value === "password" ? "password" : "invite")}
              options={[{ value: "invite", label: "Invite link" }, { value: "password", label: "A password I share" }]}
            />
          </Field>
          {firstSignIn === "invite" ? (
            <>
              <InviteOptionsFields days={inviteDays} editable={emailEditable} onDays={setInviteDays} onEditable={setEmailEditable} />
              <p className="people-help">You get one link to send. It signs them in once and asks them to choose their own password.</p>
            </>
          ) : (
            <p className="people-help">The password is shown once after the profile is created. Share it directly with the new person.</p>
          )}
        </fieldset>
        {error ? <p className="people-inline-error" role="alert">{error}</p> : null}
        <div className="people-form-actions"><Button className="people-button people-button--primary" variant="primary" type="submit" busy={saving}>{saving ? "Adding person…" : firstSignIn === "invite" ? "Add and get link" : "Add person"}</Button></div>
      </form>
    </div>
  );
}

function createTemporaryPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@$%";
  const random = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(random, (value) => alphabet[value % alphabet.length]).join("");
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
