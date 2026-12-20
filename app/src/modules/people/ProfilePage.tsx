import { useEffect, useState } from "react";

import { Button, FormDialog, useForm } from "../../ui";
import { useSession } from "../../shell/session";
import { canAdminPeople, canWritePeople } from "./access";
import { DeletePersonDialog } from "./delete-person";
import { AccessStatus, EmailsEditor, InviteLinkDialog, formatDay, invitable } from "./access-ui";
import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar, RemovePhotoDialog, SectionTitle, formatLocalTime, usePeopleNavigate, usePhotoShown } from "./components";
import { peopleApi } from "./people-api";
import type { Department, Person, PersonEmail, Team } from "./types";

export function ProfilePage({ id }: { id: string }) {
  const { me } = useSession();
  const canAdmin = canAdminPeople(me.permissions);
  const canWrite = canWritePeople(me.permissions);
  const [inviting, setInviting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirming, setConfirming] = useState<"deactivate" | "withdraw" | null>(null);
  const navigate = usePeopleNavigate();
  const [person, setPerson] = useState<Person | null>(null);
  const [manager, setManager] = useState<Person | null>(null);
  // Keyed by the person they belong to: the person and their reports load at the same time, in either order.
  const [reportsOf, setReportsOf] = useState<{ id: string; items: Person[]; error: string | null } | null>(null);
  // Until they arrive the section shows the loading state, never a count or "No direct reports", so it never flashes a wrong 0.
  const reportsLoaded = reportsOf?.id === id;
  const reports = reportsOf?.id === id ? reportsOf.items : [];
  const reportError = reportsOf?.id === id ? reportsOf.error : null;
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [loadState, setLoadState] = useState<{ id: string; loading: boolean; error: string | null }>({ id: "", loading: true, error: null });
  const [now, setNow] = useState(() => new Date());
  const [notice, setNotice] = useState<string | null>(null);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  const [photoVersion, setPhotoVersion] = useState(0);
  const hasPhoto = usePhotoShown(id, photoVersion);
  const loading = loadState.id !== id || loadState.loading;
  const error = loadState.id === id ? loadState.error : null;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void peopleApi.get(id).then(
      (record) => {
        if (cancelled) return;
        setPerson(record);
        setManager(null);
        setLoadState({ id, loading: false, error: null });
        if (record.manager_id) {
          void peopleApi.get(record.manager_id).then(
            (value) => { if (!cancelled) setManager(value); },
            () => { if (!cancelled) setManager(null); },
          );
        }
      },
      (reason: unknown) => {
        if (!cancelled) setLoadState({ id, loading: false, error: messageFor(reason, "This profile could not be loaded.") });
      },
    );
    void Promise.all([peopleApi.listTeams(), peopleApi.listDepartments()]).then(
      ([teamPage, departmentPage]) => {
        if (cancelled) return;
        setTeams(teamPage);
        setDepartments(departmentPage);
      },
      () => undefined,
    );
    void peopleApi.reports(id).then(
      (items) => { if (!cancelled) setReportsOf({ id, items, error: null }); },
      (reason: unknown) => { if (!cancelled) setReportsOf({ id, items: [], error: messageFor(reason, "Reports could not be loaded.") }); },
    );
    return () => { cancelled = true; };
  }, [id]);

  const reload = () => {
    void peopleApi.get(id).then((record) => setPerson(record), () => undefined);
  };

  const emailsChanged = (items: PersonEmail[]) => {
    if (!person) return;
    const primary = items.find((item) => item.primary)?.email ?? person.email;
    setPerson({ ...person, email: primary, secondary_emails: items.filter((item) => !item.primary).map((item) => item.email) });
  };

  if (loading) return <Loading label="Loading profile…" />;
  if (error) return <ErrorState error={error} retry={() => window.location.reload()} />;
  if (!person) return <p className="people-empty-inline">This profile is unavailable.</p>;

  const teamNames = (person.team_ids ?? []).map((teamId) => teams.find((team) => team.id === teamId)?.name).filter((name): name is string => Boolean(name));
  const department = departments.find((item) => item.id === person.department_id)?.name;
  const localTime = formatLocalTime(person.timezone, now);
  const active = person.active !== false;

  return (
    <div className="people-content">
      <PageHeader
        crumb
        title={person.name}
        action={<PeopleLink to="/people" className="ui-btn people-button people-button--secondary">Back to directory</PeopleLink>}
      />
      <section className="people-profile" aria-label={`${person.name} profile`}>
        <aside className="people-profile-identity">
          <PersonAvatar id={person.id} name={person.name} size="profile" version={photoVersion} />
          <div className="people-profile-name">
            <h2>{person.name}</h2>
            {person.title ? <p className="people-profile-title">{person.title}</p> : null}
            <AccessStatus person={person} />
            {person.invite ? <p className="people-muted">Invite link {person.invite.state === "open" ? "works until" : "expired on"} {formatDay(person.invite.expires_at)}</p> : null}
          </div>
          <div className="people-profile-actions">
            {me.id === person.id ? <PeopleLink to="/people/me/edit" className="ui-btn people-button people-button--secondary">Edit my profile</PeopleLink> : null}
            {canWrite && invitable(person) ? <Button className="people-button people-button--secondary" icon="link" type="button" onClick={() => setInviting(true)}>{person.invite ? "Copy new invite link" : "Copy invite link"}</Button> : null}
            {canWrite && person.invite ? <Button variant="ghost" className="people-text-button" type="button" onClick={() => setConfirming("withdraw")}>Withdraw invite link</Button> : null}
            {(me.id === person.id || canWrite) && hasPhoto ? <Button variant="ghost" className="people-text-button" type="button" onClick={() => setRemovingPhoto(true)}>Remove photo</Button> : null}
            {canAdmin && me.id !== person.id ? <Button variant="danger" className="people-text-button people-deactivate" type="button" onClick={() => setConfirming("deactivate")} disabled={!active}>Deactivate person</Button> : null}
            {canAdmin && me.id !== person.id ? <Button variant="danger" className="people-text-button" icon="trash" type="button" onClick={() => setDeleting(true)}>Delete person…</Button> : null}
          </div>
          {notice ? <p className="people-inline-note" role="status">{notice}</p> : null}
        </aside>
        <div className="people-profile-details">
          <section className="people-detail-section">
            <SectionTitle title="Work" />
            <dl className="people-detail-grid">
              <Detail label="Department">{department || "Not assigned"}</Detail>
              <Detail label="Team">{teamNames.join(", ") || "Not assigned"}</Detail>
              <Detail label="Manager">{manager ? <PeopleLink to={`/people/${manager.id}`}>{manager.name}</PeopleLink> : person.manager_id ? "Loading manager" : "No manager"}</Detail>
              <Detail label="Local time">{localTime ? `${localTime} · ${person.timezone}` : person.timezone || "Not set"}</Detail>
              <Detail label="Status">{person.status_text ? `${person.status_emoji ? `${person.status_emoji} ` : ""}${person.status_text}` : "No status set"}</Detail>
            </dl>
          </section>
          <section className="people-detail-section">
            <SectionTitle title="Contact" />
            <dl className="people-detail-grid">
              <Detail label="Email"><a href={`mailto:${person.email}`}>{person.email}</a>{(person.secondary_emails ?? []).map((email) => <span key={email} className="people-secondary-email"><a href={`mailto:${email}`}>{email}</a></span>)}</Detail>
              <Detail label="Phone">{person.phone ? <a href={`tel:${person.phone}`}>{person.phone}</a> : "Not set"}</Detail>
              <Detail label="Location">{person.location || "Not set"}</Detail>
              <Detail label="Pronouns">{person.pronouns || "Not set"}</Detail>
            </dl>
          </section>
          {me.id === person.id || canWrite ? (
            <section className="people-detail-section">
              <SectionTitle title="Emails" />
              <EmailsEditor key={person.id} person={person} onChanged={emailsChanged} />
            </section>
          ) : null}
          {person.bio ? <section className="people-detail-section"><SectionTitle title="About" /><p className="people-bio">{person.bio}</p></section> : null}
          <section className="people-detail-section">
            <SectionTitle title="Direct reports" count={reportsLoaded ? reports.length : undefined} />
            {reportsLoaded ? null : <Loading label="Loading reports…" />}
            {reportError ? <p className="people-inline-error" role="status">{reportError}</p> : null}
            {reportsLoaded && !reportError && reports.length === 0 ? <p className="people-muted">No direct reports</p> : null}
            {reports.length > 0 ? <ul className="people-report-list">{reports.map((report) => (
              <li key={report.id}><PeopleLink to={`/people/${report.id}`}><PersonAvatar id={report.id} name={report.name} size="small" /><span><strong>{report.name}</strong><small>{report.title || "Title not set"}</small></span><span aria-hidden="true">→</span></PeopleLink></li>
            ))}</ul> : null}
          </section>
        </div>
      </section>
      {removingPhoto ? (
        <RemovePhotoDialog
          person={person}
          self={me.id === person.id}
          onClose={() => setRemovingPhoto(false)}
          onRemoved={() => {
            setRemovingPhoto(false);
            setPhotoVersion(Date.now());
            setNotice(`${me.id === person.id ? "Your" : `${person.name}'s`} photo was removed.`);
          }}
        />
      ) : null}
      {inviting ? <InviteLinkDialog person={person} open onClose={() => setInviting(false)} onIssued={reload} /> : null}
      {confirming === "deactivate" ? (
        <ConfirmDialog
          title={`Deactivate ${person.name}?`}
          description="They will lose access to the workspace."
          submit="Deactivate"
          run={() => peopleApi.deactivate(person.id)}
          onClose={() => setConfirming(null)}
          onDone={() => {
            setConfirming(null);
            setPerson({ ...person, active: false });
            setNotice(`${person.name} has been deactivated.`);
          }}
        />
      ) : null}
      {confirming === "withdraw" ? (
        <ConfirmDialog
          title="Withdraw the invite link?"
          description={`${person.name}'s invite link stops working at once.`}
          submit="Withdraw invite link"
          run={() => peopleApi.revokeInvite(person.id)}
          onClose={() => setConfirming(null)}
          onDone={() => {
            setConfirming(null);
            setPerson({ ...person, invite: null });
            setNotice("The invite link no longer works.");
          }}
        />
      ) : null}
      {deleting ? <DeletePersonDialog person={person} onClose={() => setDeleting(false)} onDeleted={() => navigate("/people")} /> : null}
    </div>
  );
}

/** A titled confirm for a destructive action; a failure shows in the dialog. */
function ConfirmDialog({ title, description, submit, run, onClose, onDone }: { title: string; description: string; submit: string; run: () => Promise<void>; onClose: () => void; onDone: () => void }) {
  const form = useForm({ formKey: null, initial: {}, onSubmit: run, onSuccess: onDone });
  return <FormDialog danger form={form} title={title} description={description} submit={submit} onClose={onClose} />;
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="people-detail"><dt>{label}</dt><dd>{children}</dd></div>;
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
