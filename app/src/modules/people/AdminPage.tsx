import { useEffect, useState } from "react";

import { Button, CheckboxField, Form, FormActions, formKey, PickerField, SelectField, TextField, useForm } from "../../ui";
import { useSession } from "../../shell/session";
import { canWritePeople } from "./access";
import { ErrorState, Loading, PageHeader, PeopleLink, usePeopleNavigate } from "./components";
import { departmentCreator, personCreator, teamCreator } from "./creators";
import { EXPIRY_DAYS, InviteShare } from "./access-ui";
import { EMPTY_FORM, newPersonPayload, type AddPersonForm } from "./new-person";
import { peopleApi, type CreatedPerson } from "./people-api";
import { personRules, personServerCodes, personServerFields } from "./rules";
import type { Department, Team } from "./types";

/** How the new person signs in the first time: an invite link they open, or a password the admin shares. */
type FirstSignIn = "invite" | "password";

type AddPersonValues = AddPersonForm & { firstSignIn: FirstSignIn; inviteDays: string; emailEditable: boolean };

const START: AddPersonValues = { ...EMPTY_FORM, firstSignIn: "invite", inviteDays: "7", emailEditable: false };

const FIRST_SIGN_IN = [
  { value: "invite", label: "Invite link" },
  { value: "password", label: "A password I share" },
];

const INVITE_DAYS = EXPIRY_DAYS.map((value) => ({ value: String(value), label: value === 1 ? "1 day" : `${value} days` }));

const ROLES = [
  { value: "member", label: "Member" },
  { value: "guest", label: "Guest" },
  { value: "admin", label: "Admin" },
];

export function AdminPage() {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const [options, setOptions] = useState<{ teams: Team[]; departments: Department[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([peopleApi.listTeams(), peopleApi.listDepartments()]).then(
      ([teams, departments]) => {
        if (!cancelled) setOptions({ teams, departments });
      },
      (reason: unknown) => {
        if (!cancelled) setLoadError(messageFor(reason, "Form options could not be loaded."));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const cancel = <PeopleLink to="/people" className="ui-btn people-button people-button--secondary">Cancel</PeopleLink>;
  if (!canWrite) return (
    <div className="people-content people-admin-content">
      <PageHeader crumb title="Add person" action={cancel} />
      <p className="people-muted" role="status">People write permission is required to add a person.</p>
    </div>
  );
  // A reload brings the form back filled: what was typed is in the draft.
  if (loadError) return <ErrorState error={loadError} retry={() => window.location.reload()} />;
  if (!options) return <Loading label="Loading form options…" />;
  return <AddPerson teams={options.teams} departments={options.departments} />;
}

function AddPerson(props: { teams: Team[]; departments: Department[] }) {
  const navigate = usePeopleNavigate();
  const [teams, setTeams] = useState(props.teams);
  const [departments, setDepartments] = useState(props.departments);
  const [created, setCreated] = useState<{ person: CreatedPerson; password: string | null } | null>(null);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const form = useForm({
    formKey: formKey("people", "add-person"),
    initial: START,
    rules: personRules,
    serverFields: personServerFields,
    serverCodes: personServerCodes,
    afterSuccess: "reset",
    onSubmit: async (values: AddPersonValues) => {
      const password = values.firstSignIn === "password" ? createTemporaryPassword() : undefined;
      const invite = password ? undefined : { expires_in_days: Number(values.inviteDays), email_editable: values.emailEditable };
      const person = await peopleApi.create(newPersonPayload(values, departments, password, invite));
      return { person, password: password ?? null };
    },
    onSuccess: (result) => {
      setCreated(result);
      setCopied(null);
    },
  });

  const copyPassword = async (password: string) => {
    try {
      await navigator.clipboard.writeText(password);
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  };

  return (
    <div className="people-content people-admin-content">
      <PageHeader crumb title="Add person" action={<Button className="people-button people-button--secondary" onClick={() => { form.discard(); navigate("/people"); }}>Cancel</Button>} />
      {created ? (
        <section className="people-created" aria-labelledby="created-title">
          <h2 id="created-title">{created.person.name} was added</h2>
          <p><PeopleLink to={`/people/${created.person.id}`}>Open profile</PeopleLink> · {created.person.email}</p>
          {created.person.invite_link ? <InviteShare name={created.person.name} invite={created.person.invite_link} /> : null}
          {created.password ? (
            <div className="people-password-share">
              <div><strong>Password</strong><p>Share this with {created.person.name}. They can sign in with it right away.</p></div>
              <code>{created.password}</code>
              <Button className="people-button people-button--secondary" type="button" onClick={() => void copyPassword(created.password ?? "")}>{copied === "yes" ? "Copied" : "Copy password"}</Button>
              {copied === "failed" ? <p className="people-inline-error" role="alert">The password could not be copied. Select it and copy it manually.</p> : null}
            </div>
          ) : null}
        </section>
      ) : null}
      <Form form={form} className="people-form people-admin-form" aria-label="Add person">
        <fieldset>
          <legend>Person details</legend>
          <TextField name="name" label="Name" autoComplete="name" />
          <TextField name="email" label="Email" type="email" autoComplete="email" />
          <TextField name="title" label="Job title" />
          <SelectField
            name="departmentId"
            label="Department"
            options={[{ value: "", label: "No department" }, ...departments.map((item) => ({ value: item.id, label: item.name }))]}
            create={departmentCreator}
            onCreated={(option) => setDepartments((all) => [...all, { id: option.value, name: option.label }])}
          />
          <SelectField
            name="teamId"
            label="Team"
            options={[{ value: "", label: "No team" }, ...teams.map((item) => ({ value: item.id, label: item.name }))]}
            create={teamCreator}
            onCreated={(option) => setTeams((all) => [...all, { id: option.value, name: option.label }])}
          />
          <PickerField name="managerId" label="Manager" multiple={false} create={personCreator} />
          <SelectField name="role" label="Role" options={ROLES} />
          <SelectField name="firstSignIn" label="First sign-in" options={FIRST_SIGN_IN} />
          {form.values.firstSignIn === "invite" ? (
            <>
              <SelectField name="inviteDays" label="Link works for" options={INVITE_DAYS} />
              <CheckboxField name="emailEditable" label="Let them change the email when they join" />
              <p className="people-help">You get one link to send. It signs them in once and asks them to choose their own password.</p>
            </>
          ) : (
            <p className="people-help">The password is shown once after the profile is created. Share it directly with the new person.</p>
          )}
        </fieldset>
        <FormActions submit={form.submitting ? "Adding person…" : form.values.firstSignIn === "invite" ? "Add and get link" : "Add person"} className="people-form-actions" />
      </Form>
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
