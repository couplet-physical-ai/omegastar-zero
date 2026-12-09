import { useCallback, useEffect, useRef, useState } from "react";

import { appendPage, type DirectoryFilters } from "./directory-state";
import { peopleFromOrgChart } from "./org-chart";
import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar } from "./components";
import { peopleApi } from "./people-api";
import type { Department, Person, Team } from "./types";

const EMPTY_FILTERS: DirectoryFilters = { search: "", team: "", department: "", manager: "" };

type View = "grid" | "list";

export function DirectoryPage() {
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
        action={<PeopleLink to="/people/new" className="people-button people-button--primary">Add person</PeopleLink>}
      />
      <section className="people-directory" aria-label="People directory">
        <div className="people-toolbar">
          <label className="people-search">
            <span className="sr-only">Search people</span>
            <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg>
            <input
              type="search"
              name="search"
              value={filters.search}
              onChange={(event) => updateFilter("search", event.target.value)}
              placeholder="Search by name, title, or email"
            />
          </label>
          <label className="people-filter">
            <span>Team</span>
            <select value={filters.team} onChange={(event) => updateFilter("team", event.target.value)}>
              <option value="">All teams</option>
              {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
          </label>
          <label className="people-filter">
            <span>Department</span>
            <select value={filters.department} onChange={(event) => updateFilter("department", event.target.value)}>
              <option value="">All departments</option>
              {departments.map((department) => <option key={department.id} value={department.id}>{department.name}</option>)}
            </select>
          </label>
          <label className="people-filter">
            <span>Manager</span>
            <select value={filters.manager} onChange={(event) => updateFilter("manager", event.target.value)}>
              <option value="">All managers</option>
              {managerOptions.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
          </label>
          <div className="people-view-toggle" role="group" aria-label="Directory layout">
            <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")}>
              <svg aria-hidden="true" viewBox="0 0 20 20"><rect x="3" y="3" width="5" height="5" /><rect x="12" y="3" width="5" height="5" /><rect x="3" y="12" width="5" height="5" /><rect x="12" y="12" width="5" height="5" /></svg>
              <span className="sr-only">Grid view</span>
            </button>
            <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
              <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 5h14M3 10h14M3 15h14" /></svg>
              <span className="sr-only">List view</span>
            </button>
          </div>
        </div>
        <div className="people-result-line" aria-live="polite">
          <span>{loading ? "Loading directory" : `${people.length} ${people.length === 1 ? "person" : "people"}`}</span>
          {Object.values(filters).some(Boolean) ? <button type="button" className="people-text-button" onClick={clearFilters}>Clear filters</button> : null}
        </div>
        {loading ? <Loading label="Loading directory…" /> : null}
        {!loading && error ? <ErrorState error={error} retry={retry} /> : null}
        {!loading && !error && people.length === 0 ? (
          <div className="people-empty">
            <span className="people-empty-mark" aria-hidden="true"><i /><i /><i /></span>
            <h2>No people found</h2>
            <p>Try another name or remove a filter.</p>
            {Object.values(filters).some(Boolean) ? <button type="button" className="people-button people-button--secondary" onClick={clearFilters}>Clear filters</button> : null}
          </div>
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
                <span className={`people-status ${person.active === false ? "people-status--inactive" : ""}`}>
                  <i aria-hidden="true" />{person.active === false ? "Inactive" : "Active"}
                </span>
              </article>
            ))}
          </div>
        ) : null}
        {!loading && !error && people.length > 0 && view === "list" ? (
          <div className="people-table-wrap">
            <table className="people-table">
              <thead><tr><th scope="col">Person</th><th scope="col">Department</th><th scope="col">Teams</th><th scope="col">Location</th><th scope="col">Status</th></tr></thead>
              <tbody>{people.map((person) => (
                <tr key={person.id}>
                  <td><PeopleLink to={`/people/${person.id}`} className="people-table-person"><PersonAvatar id={person.id} name={person.name} size="small" /><span><strong>{person.name}</strong><small>{person.title || person.email}</small></span></PeopleLink></td>
                  <td>{person.department_id ? departmentNames.get(person.department_id) ?? "Department" : "—"}</td>
                  <td>{(person.team_ids ?? []).map((id) => teamNames.get(id) ?? "Team").join(", ") || "—"}</td>
                  <td>{person.location || "—"}</td>
                  <td><span className={`people-status ${person.active === false ? "people-status--inactive" : ""}`}><i aria-hidden="true" />{person.active === false ? "Inactive" : "Active"}</span></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : null}
        {!loading && !error && nextCursor ? (
          <div className="people-load-more" ref={sentinel}>
            {moreError ? <p className="people-inline-error" role="alert">{moreError}</p> : null}
            <button className="people-button people-button--secondary" type="button" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
