import { useEffect, useState } from "react";

import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar, SectionTitle, formatLocalTime } from "./components";
import { peopleApi } from "./people-api";
import type { Department, Person, Team } from "./types";

export function ProfilePage({ id }: { id: string }) {
  const [person, setPerson] = useState<Person | null>(null);
  const [manager, setManager] = useState<Person | null>(null);
  const [reports, setReports] = useState<Person[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [loadState, setLoadState] = useState<{ id: string; loading: boolean; error: string | null }>({ id: "", loading: true, error: null });
  const [reportError, setReportError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [notice, setNotice] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<{ id: string; roles: string[] } | null>(null);
  const loading = loadState.id !== id || loadState.loading;
  const error = loadState.id === id ? loadState.error : null;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void peopleApi.currentPersonId().then(
      (user) => { if (!cancelled) setCurrentUser({ id: user.id, roles: user.roles ?? [] }); },
      () => { if (!cancelled) setCurrentUser(null); },
    );
    void peopleApi.get(id).then(
      (record) => {
        if (cancelled) return;
        setPerson(record);
        setManager(null);
        setReports([]);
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
      (items) => { if (!cancelled) { setReports(items); setReportError(null); } },
      (reason: unknown) => { if (!cancelled) setReportError(messageFor(reason, "Reports could not be loaded.")); },
    );
    return () => { cancelled = true; };
  }, [id]);

  const deactivate = async () => {
    if (!person || person.active === false || !window.confirm(`Deactivate ${person.name}? They will lose access to the workspace.`)) return;
    setNotice(null);
    try {
      await peopleApi.deactivate(person.id);
      setPerson({ ...person, active: false });
      setNotice(`${person.name} has been deactivated.`);
    } catch (reason) {
      setNotice(messageFor(reason, "This person could not be deactivated."));
    }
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
        title={person.name}
        description={person.title || "Profile"}
        action={<PeopleLink to="/people" className="people-button people-button--secondary">Back to directory</PeopleLink>}
      />
      <section className="people-profile" aria-label={`${person.name} profile`}>
        <aside className="people-profile-identity">
          <PersonAvatar id={person.id} name={person.name} size="profile" />
          <h2>{person.name}</h2>
          {person.title ? <p className="people-profile-title">{person.title}</p> : null}
          <span className={`people-status ${active ? "" : "people-status--inactive"}`}><i aria-hidden="true" />{active ? "Active" : "Inactive"}</span>
          {currentUser?.id === person.id ? <PeopleLink to="/people/me/edit" className="people-button people-button--secondary">Edit my profile</PeopleLink> : null}
          {currentUser?.roles.some((role) => role === "admin" || role === "people:admin") ? <button className="people-text-button people-deactivate" type="button" onClick={() => void deactivate()} disabled={!active}>Deactivate person</button> : null}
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
              <Detail label="Email"><a href={`mailto:${person.email}`}>{person.email}</a></Detail>
              <Detail label="Phone">{person.phone ? <a href={`tel:${person.phone}`}>{person.phone}</a> : "Not set"}</Detail>
              <Detail label="Location">{person.location || "Not set"}</Detail>
              <Detail label="Pronouns">{person.pronouns || "Not set"}</Detail>
            </dl>
          </section>
          {person.bio ? <section className="people-detail-section"><SectionTitle title="About" /><p className="people-bio">{person.bio}</p></section> : null}
          <section className="people-detail-section">
            <SectionTitle title="Direct reports" count={reports.length} />
            {reportError ? <p className="people-inline-error" role="status">{reportError}</p> : null}
            {!reportError && reports.length === 0 ? <p className="people-muted">No direct reports</p> : null}
            {reports.length > 0 ? <ul className="people-report-list">{reports.map((report) => (
              <li key={report.id}><PeopleLink to={`/people/${report.id}`}><PersonAvatar id={report.id} name={report.name} size="small" /><span><strong>{report.name}</strong><small>{report.title || "Title not set"}</small></span><span aria-hidden="true">→</span></PeopleLink></li>
            ))}</ul> : null}
          </section>
        </div>
      </section>
    </div>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="people-detail"><dt>{label}</dt><dd>{children}</dd></div>;
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
