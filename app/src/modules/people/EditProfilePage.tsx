import { useEffect, useMemo, useState } from "react";

import { useSession } from "../../shell/session";
import { Button, DateField, Form, FormActions, FormField, formKey, PickerField, SelectField, TextAreaField, TextField, useForm } from "../../ui";
import { canWritePeople } from "./access";
import { EmailsEditor } from "./access-ui";
import { CropPreview } from "./CropPreview";
import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar, RemovePhotoDialog, usePeopleNavigate, usePhotoShown } from "./components";
import { departmentCreator, personCreator } from "./creators";
import { peopleApi } from "./people-api";
import { profileRules, profileServerCodes, profileServerFields, type ProfileValues } from "./rules";
import type { Department, Person, PersonPatch } from "./types";

export function EditProfilePage() {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const [loaded, setLoaded] = useState<{ person: Person; departments: Department[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // The signed-in person's id comes from the session, so both reads start at once.
    void Promise.all([peopleApi.get(me.id), canWrite ? peopleApi.listDepartments() : Promise.resolve([])]).then(
      ([person, departments]) => {
        if (!cancelled) setLoaded({ person, departments });
      },
    ).catch((reason: unknown) => {
      if (!cancelled) setError(messageFor(reason, "Your profile could not be loaded."));
    });
    return () => { cancelled = true; };
  }, [canWrite, me.id]);

  // A reload brings the form back filled: what was typed is in the draft.
  if (error) return <ErrorState error={error} retry={() => window.location.reload()} />;
  if (!loaded) return <Loading label="Loading your profile…" />;
  return <EditProfile person={loaded.person} departments={loaded.departments} canWrite={canWrite} />;
}

function startValues(person: Person): ProfileValues {
  return {
    name: person.name,
    title: person.title ?? "",
    departmentId: person.department_id ?? "",
    managerId: person.manager_id ?? "",
    phone: person.phone ?? "",
    location: person.location ?? "",
    timezone: person.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    pronouns: person.pronouns ?? "",
    bio: person.bio ?? "",
    status_text: person.status_text ?? "",
    status_emoji: person.status_emoji ?? "",
    start_date: person.start_date ?? "",
    photo: null,
  };
}

/** The changes to send. Department, manager and start date need People write, so they go only when they changed. */
function profilePatch(values: ProfileValues, person: Person, canWrite: boolean): PersonPatch {
  const patch: PersonPatch = {
    name: values.name.trim(),
    title: values.title.trim(),
    phone: values.phone.trim(),
    location: values.location.trim(),
    timezone: values.timezone.trim(),
    pronouns: values.pronouns.trim(),
    bio: values.bio.trim(),
    status_text: values.status_text.trim(),
    status_emoji: values.status_emoji.trim(),
  };
  if (!canWrite) return patch;
  if (values.departmentId !== (person.department_id ?? "")) patch.department_id = values.departmentId || null;
  if (values.managerId !== (person.manager_id ?? "")) patch.manager_id = values.managerId || null;
  if (values.start_date && values.start_date !== (person.start_date ?? "")) patch.start_date = values.start_date;
  return patch;
}

function EditProfile({ person, canWrite, ...props }: { person: Person; departments: Department[]; canWrite: boolean }) {
  const navigate = usePeopleNavigate();
  const [departments, setDepartments] = useState(props.departments);
  const [saved, setSaved] = useState(false);
  // The emails change on their own, outside the form; the aside follows the primary one.
  const [shown, setShown] = useState(person);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  const [photoVersion, setPhotoVersion] = useState(0);
  const hasPhoto = usePhotoShown(person.id, photoVersion);
  const [photoNote, setPhotoNote] = useState("");
  const form = useForm({
    formKey: formKey("people", "edit-profile", person.id),
    initial: startValues(person),
    rules: profileRules,
    serverFields: profileServerFields,
    serverCodes: profileServerCodes,
    onSubmit: async (values: ProfileValues) => {
      await peopleApi.update(person.id, profilePatch(values, person, canWrite));
      if (values.photo) await peopleApi.uploadPhoto(person.id, values.photo);
    },
    onSuccess: () => setSaved(true),
  });
  // The profile opens half a second after "Profile saved." shows; leaving the page first cancels it.
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => navigate(`/people/${person.id}`), 500);
    return () => window.clearTimeout(timer);
  }, [saved, navigate, person.id]);
  const self = useMemo(() => new Set([person.id]), [person.id]);
  const { photo } = form.values;
  const [cropped, setCropped] = useState<{ image: Blob; url: string } | null>(null);
  useEffect(() => () => {
    if (cropped) URL.revokeObjectURL(cropped.url);
  }, [cropped]);
  const photoPreview = cropped && cropped.image === photo ? cropped.url : null;
  const acceptCrop = (image: Blob) => {
    setCropped({ image, url: URL.createObjectURL(image) });
    form.set("photo", image);
  };
  const photoHint = form.fileHints.photo && !photo ? "The photo you cropped before was not kept. Choose it again." : undefined;
  const leave = () => navigate(`/people/${person.id}`);

  return (
    <div className="people-content people-edit-content">
      <PageHeader
        title="Edit my profile"
        action={<PeopleLink to={`/people/${person.id}`} className="ui-btn people-button people-button--secondary" onNavigate={() => form.discard()}>Cancel</PeopleLink>}
      />
      <Form form={form} className="people-form" aria-label="Edit my profile">
        <div className="people-form-layout">
          <div className="people-form-fields">
            <fieldset>
              <legend>About you</legend>
              <TextField name="name" label="Name" autoComplete="name" />
              <TextField name="title" label="Job title" autoComplete="off" />
              <TextField name="pronouns" label="Pronouns" autoComplete="off" />
              <TextAreaField name="bio" label="About" rows={4} />
            </fieldset>
            {canWrite ? (
              <fieldset>
                <legend>Work</legend>
                <SelectField
                  name="departmentId"
                  label="Department"
                  options={[{ value: "", label: "No department" }, ...departments.map((item) => ({ value: item.id, label: item.name }))]}
                  create={departmentCreator}
                  onCreated={(option) => setDepartments((all) => [...all, { id: option.value, name: option.label }])}
                />
                <PickerField name="managerId" label="Manager" multiple={false} emptyLabel="No manager" exclude={self} create={personCreator} />
                <DateField name="start_date" label="Start date" />
              </fieldset>
            ) : null}
            <fieldset>
              <legend>Contact</legend>
              <TextField name="phone" label="Phone" type="tel" autoComplete="tel" />
              <TextField name="location" label="Location" autoComplete="off" />
              <TextField name="timezone" label="Time zone" autoComplete="off" placeholder="America/Chicago" />
              <TextField name="status_text" label="Status" autoComplete="off" placeholder="What are you working on?" />
              <TextField name="status_emoji" label="Status symbol" autoComplete="off" placeholder="Optional emoji" />
            </fieldset>
            <FormField name="photo" label="Profile photo" hint={photoHint}>
              {(field) => <CropPreview id={field.id} onCrop={acceptCrop} invalid={Boolean(field.error)} describedBy={field.describedBy} />}
            </FormField>
            <div className="people-photo-remove">
              {hasPhoto ? <Button variant="ghost" className="people-text-button" type="button" onClick={() => setRemovingPhoto(true)}>Remove photo</Button> : null}
              {photoNote ? <span className="people-muted" role="status">{photoNote}</span> : null}
            </div>
          </div>
          <aside className="people-form-aside">
            <div className="people-profile-preview">
              <h2>Preview</h2>
              {photoPreview ? <img src={photoPreview} alt="Cropped profile photo preview" /> : <PersonAvatar id={person.id} name={person.name} size="profile" version={photoVersion} />}
              <strong>{form.values.name.trim() || "Your name"}</strong>
              <span>{form.values.title.trim() || "Job title"}</span>
            </div>
            <p className="people-muted">Primary email: {shown.email}</p>
          </aside>
        </div>
        {saved ? <p className="people-inline-note" role="status">Profile saved.</p> : null}
        <FormActions submit={form.submitting ? "Saving…" : "Save changes"} onCancel={leave} className="people-form-actions" />
      </Form>
      {removingPhoto ? (
        <RemovePhotoDialog
          person={person}
          self
          onClose={() => setRemovingPhoto(false)}
          onRemoved={() => {
            setRemovingPhoto(false);
            setPhotoVersion(Date.now());
            setPhotoNote("Photo removed.");
          }}
        />
      ) : null}
      <section className="people-form people-emails-section" aria-labelledby="my-emails">
        <h2 id="my-emails">Emails</h2>
        <EmailsEditor person={shown} onChanged={(items) => setShown({ ...shown, email: items.find((item) => item.primary)?.email ?? shown.email, secondary_emails: items.filter((item) => !item.primary).map((item) => item.email) })} />
      </section>
    </div>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
