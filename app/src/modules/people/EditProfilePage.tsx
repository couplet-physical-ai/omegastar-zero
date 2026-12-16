import { useEffect, useState, type FormEvent } from "react";

import { Button, Field as UiField, Input, Textarea } from "../../ui";
import { EmailsEditor } from "./access-ui";
import { CropPreview } from "./CropPreview";
import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar, usePeopleNavigate } from "./components";
import { peopleApi } from "./people-api";
import type { Person, PersonPatch } from "./types";

interface ProfileForm {
  name: string;
  title: string;
  phone: string;
  location: string;
  timezone: string;
  pronouns: string;
  bio: string;
  status_text: string;
  status_emoji: string;
}

const EMPTY_FORM: ProfileForm = {
  name: "",
  title: "",
  phone: "",
  location: "",
  timezone: "",
  pronouns: "",
  bio: "",
  status_text: "",
  status_emoji: "",
};

export function EditProfilePage() {
  const navigate = usePeopleNavigate();
  const [person, setPerson] = useState<Person | null>(null);
  const [form, setForm] = useState<ProfileForm>(EMPTY_FORM);
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void peopleApi.currentPersonId().then(
      ({ id }) => peopleApi.get(id).then(
        (record) => {
          if (cancelled) return;
          setPerson(record);
          setForm({
            name: record.name,
            title: record.title ?? "",
            phone: record.phone ?? "",
            location: record.location ?? "",
            timezone: record.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
            pronouns: record.pronouns ?? "",
            bio: record.bio ?? "",
            status_text: record.status_text ?? "",
            status_emoji: record.status_emoji ?? "",
          });
          setLoading(false);
        },
      ),
    ).catch((reason: unknown) => {
      if (cancelled) return;
      setError(messageFor(reason, "Your profile could not be loaded."));
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => () => {
    if (photoPreview) URL.revokeObjectURL(photoPreview);
  }, [photoPreview]);

  const acceptCrop = (image: Blob) => {
    setPhoto(image);
    setPhotoPreview(URL.createObjectURL(image));
  };

  const setField = (key: keyof ProfileForm, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!person) return;
    const name = form.name.trim();
    if (!name) {
      setError("Enter your name before saving.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    const patch: PersonPatch = {
      name,
      title: form.title.trim(),
      phone: form.phone.trim(),
      location: form.location.trim(),
      timezone: form.timezone.trim(),
      pronouns: form.pronouns.trim(),
      bio: form.bio.trim(),
      status_text: form.status_text.trim(),
      status_emoji: form.status_emoji.trim(),
    };
    try {
      await peopleApi.update(person.id, patch);
      if (photo) await peopleApi.uploadPhoto(person.id, photo);
      setNotice("Profile saved.");
      window.setTimeout(() => navigate(`/people/${person.id}`), 500);
    } catch (reason) {
      setError(messageFor(reason, "Your profile could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <Loading label="Loading your profile…" />;
  if (error && !person) return <ErrorState error={error} retry={() => window.location.reload()} />;
  if (!person) return <p className="people-empty-inline">Your profile is unavailable.</p>;

  return (
    <div className="people-content people-edit-content">
      <PageHeader
        title="Edit my profile"
        action={<PeopleLink to={`/people/${person.id}`} className="ui-btn people-button people-button--secondary">Cancel</PeopleLink>}
      />
      <form className="people-form" onSubmit={(event) => void save(event)}>
        <div className="people-form-layout">
          <div className="people-form-fields">
            <fieldset>
              <legend>About you</legend>
              <Field label="Name" name="name" value={form.name} onChange={(value) => setField("name", value)} required />
              <Field label="Job title" name="title" value={form.title} onChange={(value) => setField("title", value)} />
              <Field label="Pronouns" name="pronouns" value={form.pronouns} onChange={(value) => setField("pronouns", value)} />
              <UiField label="About"><Textarea name="bio" rows={4} value={form.bio} onChange={(event) => setField("bio", event.target.value)} /></UiField>
            </fieldset>
            <fieldset>
              <legend>Contact</legend>
              <Field label="Phone" name="phone" type="tel" value={form.phone} onChange={(value) => setField("phone", value)} />
              <Field label="Location" name="location" value={form.location} onChange={(value) => setField("location", value)} />
              <Field label="Time zone" name="timezone" value={form.timezone} onChange={(value) => setField("timezone", value)} placeholder="America/Chicago" />
              <Field label="Status" name="status_text" value={form.status_text} onChange={(value) => setField("status_text", value)} placeholder="What are you working on?" />
              <Field label="Status symbol" name="status_emoji" value={form.status_emoji} onChange={(value) => setField("status_emoji", value)} placeholder="Optional emoji" />
            </fieldset>
            <CropPreview onCrop={acceptCrop} />
          </div>
          <aside className="people-form-aside">
            <div className="people-profile-preview">
              <h2>Preview</h2>
              {photoPreview ? <img src={photoPreview} alt="Cropped profile photo preview" /> : <PersonAvatar id={person.id} name={person.name} size="profile" />}
              <strong>{form.name.trim() || "Your name"}</strong>
              <span>{form.title.trim() || "Job title"}</span>
            </div>
            <p className="people-muted">Primary email: {person.email}</p>
          </aside>
        </div>
        {error ? <p className="people-inline-error" role="alert">{error}</p> : null}
        {notice ? <p className="people-inline-note" role="status">{notice}</p> : null}
        <div className="people-form-actions">
          <PeopleLink to={`/people/${person.id}`} className="ui-btn people-button people-button--secondary">Cancel</PeopleLink>
          <Button className="people-button people-button--primary" variant="primary" type="submit" busy={saving}>{saving ? "Saving…" : "Save changes"}</Button>
        </div>
      </form>
      <section className="people-form people-emails-section" aria-labelledby="my-emails">
        <h2 id="my-emails">Emails</h2>
        <EmailsEditor person={person} onChanged={(items) => setPerson({ ...person, email: items.find((item) => item.primary)?.email ?? person.email, secondary_emails: items.filter((item) => !item.primary).map((item) => item.email) })} />
      </section>
    </div>
  );
}

function Field({
  label,
  name,
  value,
  onChange,
  type = "text",
  required = false,
  placeholder,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  placeholder?: string;
}) {
  const fieldLabel = <>{label}{required ? <em>Required</em> : null}</>;
  return (
    <UiField label={fieldLabel}>
      {(id) => <Input id={id} type={type} name={name} value={value} onChange={(event) => onChange(event.target.value)} required={required} placeholder={placeholder} autoComplete={name === "phone" ? "tel" : name === "name" ? "name" : "off"} />}
    </UiField>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
