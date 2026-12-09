import { useCallback, useEffect, useRef, useState } from "react";

import { Button, Icon, SearchField, Select, Table as UiTable } from "../../ui";
import { useSession } from "../../shell/session";
import { canWritePeople } from "./access";
import { appendPage, type DirectoryFilters } from "./directory-state";
import { peopleFromOrgChart } from "./org-chart";
import { EmptyState, ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar, PersonStatus } from "./components";
import { peopleApi } from "./people-api";
import type { Department, Person, Team } from "./types";

const EMPTY_FILTERS: DirectoryFilters = { search: "", team: "", department: "", manager: "" };

type View = "grid" | "list";

export function DirectoryPage() {
  const { me } = useSession();
  const canWrite = canWritePeople(me.permissions);
  const [filters, setFilters] = useState<DirectoryFilters>(EMPTY_FILTERS);
  const [people, setPeople] = useState<Person[]>([]);
  const [managerOptions, setManagerOptions] = useState<Person[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [view, setView] = useState<View>("grid");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const sentinel = useRef<HTMLDivElement | null>(null);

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
    void peopleApi.orgChart().then(
      (nodes) => { if (!cancelled) setManagerOptions(peopleFromOrgChart(nodes)); },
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
        description="Find people, teams and reporting lines."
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
          <label className="people-filter"><span>Manager</span><Select value={filters.manager} onChange={(value) => updateFilter("manager", value)} options={[{ value: "", label: "All managers" }, ...managerOptions.map((person) => ({ value: person.id, label: person.name }))]} /></label>
          <div className="people-view-toggle" role="group" aria-label="Directory layout">
            <Button variant={view === "grid" ? "default" : "ghost"} aria-pressed={view === "grid"} onClick={() => setView("grid")}><Icon name="grid" size={18} /><span className="sr-only">Grid view</span></Button>
            <Button variant={view === "list" ? "default" : "ghost"} aria-pressed={view === "list"} onClick={() => setView("list")}><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 5h14M3 10h14M3 15h14" /></svg><span className="sr-only">List view</span></Button>
          </div>
        </div>
        <div className="people-result-line" aria-live="polite">
          <span>{loading ? "Loading directory" : `${people.length} ${people.length === 1 ? "person" : "people"}`}</span>
          {Object.values(filters).some(Boolean) ? <Button type="button" variant="ghost" className="people-text-button" onClick={clearFilters}>Clear filters</Button> : null}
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
                <PersonStatus active={person.active !== false} />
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
                { key: "status", header: "Status", render: (person) => <PersonStatus active={person.active !== false} /> },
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
    </div>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
