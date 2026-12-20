import { useCallback, useEffect, useRef, useState } from "react";

import { Button, Icon, IconButton, PeoplePicker, SearchField, Select, Switch, Table as UiTable } from "../../ui";
import { useSession } from "../../shell/session";
import { canAdminPeople, canWritePeople } from "./access";
import { DeletePersonDialog, PersonMenu, deleteEntry } from "./delete-person";
import { AccessStatus, InviteLinkDialog, accessLabel, invitable } from "./access-ui";
import { appendPage, type DirectoryFilters } from "./directory-state";
import { EmptyState, ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar } from "./components";
import { peopleApi } from "./people-api";
import type { Department, Person, Team } from "./types";

const EMPTY_FILTERS: DirectoryFilters = { search: "", team: "", department: "", manager: "" };

type View = "grid" | "list";

export function DirectoryPage() {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const canAdmin = canAdminPeople(me.permissions);
  const [deleting, setDeleting] = useState<Person | null>(null);
  const [filters, setFilters] = useState<DirectoryFilters>(EMPTY_FILTERS);
  const [people, setPeople] = useState<Person[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [view, setView] = useState<View>("grid");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const sentinel = useRef<HTMLDivElement | null>(null);
  const [inviting, setInviting] = useState<Person | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void peopleApi.list(filters).then(
        (page) => {
          if (cancelled) return;
          setPeople(page.items);
          setNextCursor(page.next_cursor);
          setLoading(false);
        },
        (reason: unknown) => {
          if (cancelled) return;
          setError(messageFor(reason, "People could not be loaded."));
          setLoading(false);
        },
      );
    }, filters.search ? 250 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [filters]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([peopleApi.listTeams(), peopleApi.listDepartments()]).then(
      ([teamPage, departmentPage]) => {
        if (cancelled) return;
        setTeams(teamPage);
        setDepartments(departmentPage);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await peopleApi.list(filters, nextCursor);
      setPeople((current) => appendPage(current, page));
      setNextCursor(page.next_cursor);
    } catch (reason) {
      setMoreError(messageFor(reason, "More people could not be loaded."));
    } finally {
      setLoadingMore(false);
    }
  }, [filters, loadingMore, nextCursor]);

  useEffect(() => {
    const target = sentinel.current;
    if (!target || !nextCursor || loadingMore || loading || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.target === target && entry.isIntersecting)) void loadMore();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading, loadMore, loadingMore, nextCursor]);

  const teamNames = new Map(teams.map((team) => [team.id, team.name]));
  const departmentNames = new Map(departments.map((department) => [department.id, department.name]));
  const updateFilter = (key: keyof DirectoryFilters, value: string) => {
    setLoading(true);
    setError(null);
    setMoreError(null);
    setFilters((current) => ({ ...current, [key]: value }));
  };
  const clearFilters = () => {
    setLoading(true);
    setError(null);
    setMoreError(null);
    setFilters(EMPTY_FILTERS);
  };
  const retry = () => {
    setLoading(true);
    setError(null);
    setFilters((current) => ({ ...current }));
  };

  return (
    <div className="people-content">
      <PageHeader
        title="Directory"
        action={canWrite ? <PeopleLink to="/people/new" className="ui-btn ui-btn--primary people-button people-button--primary">Add person</PeopleLink> : undefined}
      />
      <section className="people-directory" aria-label="People directory">
        <div className="people-toolbar">
          <SearchField
            className="people-search"
            label="Search people"
            name="search"
            value={filters.search}
            onChange={(value) => updateFilter("search", value)}
            placeholder="Search by name, title, or email"
          />
          <label className="people-filter"><span>Team</span><Select value={filters.team} onChange={(value) => updateFilter("team", value)} options={[{ value: "", label: "All teams" }, ...teams.map((team) => ({ value: team.id, label: team.name }))]} /></label>
          <label className="people-filter"><span>Department</span><Select value={filters.department} onChange={(value) => updateFilter("department", value)} options={[{ value: "", label: "All departments" }, ...departments.map((department) => ({ value: department.id, label: department.name }))]} /></label>
          <div className="people-filter people-filter--person"><span aria-hidden="true">Manager</span><PeoplePicker label="Manager" multiple={false} placeholder="All managers" value={filters.manager ? [filters.manager] : []} onChange={(next) => updateFilter("manager", next[0] ?? "")} /></div>
          {canAdmin ? (
            <label className="people-filter people-filter--switch">
              <span>Show inactive</span>
              <Switch label="Show inactive people only" checked={Boolean(filters.inactive)} onChange={(on) => { setLoading(true); setError(null); setMoreError(null); setFilters((current) => ({ ...current, inactive: on })); }} />
            </label>
          ) : null}
        </div>
        <div className="people-result-line">
          <span aria-live="polite">{loading ? "Loading directory" : `${people.length} ${people.length === 1 ? "person" : "people"}`}</span>
          {Object.values(filters).some(Boolean) ? <Button type="button" variant="ghost" className="people-text-button" onClick={clearFilters}>Clear filters</Button> : null}
          <div className="people-view-toggle" role="group" aria-label="Directory layout">
            <Button variant="ghost" size="sm" aria-pressed={view === "grid"} onClick={() => setView("grid")}><Icon name="grid" size={15} /><span className="sr-only">Grid view</span></Button>
            <Button variant="ghost" size="sm" aria-pressed={view === "list"} onClick={() => setView("list")}><Icon name="list" size={15} /><span className="sr-only">List view</span></Button>
          </div>
        </div>
        {loading ? <Loading label="Loading directory…" /> : null}
        {!loading && error ? <ErrorState error={error} retry={retry} /> : null}
        {!loading && !error && people.length === 0 ? (
          <EmptyState title="No people found" body="Try another name or remove a filter." action={Object.values(filters).some(Boolean) ? <Button onClick={clearFilters}>Clear filters</Button> : undefined} />
        ) : null}
        {!loading && !error && people.length > 0 && view === "grid" ? (
          <div className="people-card-grid">
            {people.map((person) => (
              <article key={person.id} className="people-card">
                <PeopleLink to={`/people/${person.id}`} className="people-card-main">
                  <PersonAvatar id={person.id} name={person.name} size="large" />
                  <span className="people-card-copy">
                    <strong>{person.name}</strong>
                    <span>{person.title || "Title not set"}</span>
                  </span>
                </PeopleLink>
                <div className="people-card-meta">
                  <span>{person.department_id ? departmentNames.get(person.department_id) ?? "Department" : "No department"}</span>
                  <span className="people-card-team">{(person.team_ids ?? []).map((id) => teamNames.get(id) ?? "Team").join(", ") || "No team"}</span>
                </div>
                <AccessStatus person={person} />
                {canAdmin ? <div className="people-card-actions"><PersonMenu person={person} items={deleteEntry(person, me.id, () => setDeleting(person))} /></div> : null}
                {invitable(person) ? (
                  <div className="people-card-invite">
                    <span>{accessLabel(person)}</span>
                    {canWrite ? (
                      <Button size="sm" variant="ghost" icon="link" onClick={() => setInviting(person)}>
                        Copy invite link
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        ) : null}
        {!loading && !error && people.length > 0 && view === "list" ? (
          <div className="people-table-frame">
            <UiTable<Person>
              label="People directory"
              rows={people}
              rowKey={(person) => person.id}
              columns={[
                { key: "person", header: "Person", render: (person) => <PeopleLink to={`/people/${person.id}`} className="people-table-person"><PersonAvatar id={person.id} name={person.name} size="small" /><span><strong>{person.name}</strong><small>{person.title || person.email}</small></span></PeopleLink> },
                { key: "department", header: "Department", render: (person) => person.department_id ? departmentNames.get(person.department_id) ?? "Department" : "—" },
                { key: "teams", header: "Teams", render: (person) => (person.team_ids ?? []).map((id) => teamNames.get(id) ?? "Team").join(", ") || "—" },
                { key: "location", header: "Location", render: (person) => person.location || "—" },
                { key: "status", header: "Status", render: (person) => <AccessStatus person={person} /> },
                ...(canWrite || canAdmin
                  ? [{
                      key: "actions",
                      header: <span className="sr-only">Actions</span>,
                      render: (person: Person) => (
                        <span className="people-row-actions">
                          {canWrite && invitable(person) ? (
                            <IconButton icon="link" size="sm" label={`Copy invite link for ${person.name}`} onClick={() => setInviting(person)} />
                          ) : null}
                          {canAdmin ? <PersonMenu person={person} items={deleteEntry(person, me.id, () => setDeleting(person))} /> : null}
                        </span>
                      ),
                    }]
                  : []),
              ]}
            />
          </div>
        ) : null}
        {!loading && !error && nextCursor ? (
          <div className="people-load-more" ref={sentinel}>
            {moreError ? <p className="people-inline-error" role="alert">{moreError}</p> : null}
            <Button className="people-button people-button--secondary" type="button" onClick={() => void loadMore()} busy={loadingMore}>
              {loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        ) : null}
      </section>
      {deleting ? (
        <DeletePersonDialog
          person={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            const gone = deleting.id;
            setDeleting(null);
            setPeople((current) => current.filter((person) => person.id !== gone));
          }}
        />
      ) : null}
      {inviting ? (
        <InviteLinkDialog
          person={inviting}
          open
          onClose={() => setInviting(null)}
          onIssued={() => setFilters((current) => ({ ...current }))}
        />
      ) : null}
    </div>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
