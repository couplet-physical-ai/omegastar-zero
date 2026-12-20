import { useEffect, useState } from "react";

import { ErrorState, Loading, PageHeader, PeopleLink, PersonAvatar } from "./components";
import { peopleApi } from "./people-api";
import { buildOrgTree, peopleFromOrgChart } from "./org-chart";
import type { OrgNode, Person } from "./types";

export function OrgChartPage() {
  const [people, setPeople] = useState<Person[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void peopleApi.orgChart().then(
      (nodes) => {
        if (cancelled) return;
        setPeople(peopleFromOrgChart(nodes));
        setLoading(false);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setError(messageFor(reason, "The org chart could not be loaded."));
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, []);

  if (loading) return <Loading label="Loading org chart…" />;
  if (error) return <ErrorState error={error} retry={() => window.location.reload()} />;

  const tree = buildOrgTree(people.filter((person) => person.active !== false));
  return (
    <div className="people-content">
      <PageHeader title="Org chart" />
      <p className="people-hint">Select a person to show or hide their reports.</p>
      {tree.length === 0 ? <p className="people-muted">No reporting relationships to show.</p> : (
        <div className="people-org-chart" aria-label="Company org chart">
          <ul className="people-org-roots">{tree.map((node) => <OrgBranch key={node.person.id} node={node} depth={0} />)}</ul>
        </div>
      )}
    </div>
  );
}

/**
 * The depth from which phones and tablets stop indenting (people.css). Deeper reports line up under a person at this
 * depth, so a chain of any length fits the screen. Each of those rows names its level.
 */
export const ORG_FLAT_DEPTH = 6;

function OrgBranch({ node, depth }: { node: OrgNode; depth: number }) {
  const hasReports = node.reports.length > 0;
  const flat = depth >= ORG_FLAT_DEPTH;
  return (
    <li className="people-org-branch">
      <details open={depth === 0}>
        <summary>
          <PersonAvatar id={node.person.id} name={node.person.name} size="small" />
          <span className="people-org-person">
            <strong>{node.person.name}</strong>
            <small>
              {flat ? <span className="people-org-level">Level {depth + 1} · </span> : null}
              {node.person.title || "Title not set"}
            </small>
          </span>
          {hasReports ? <span className="people-org-count">{node.reports.length} {node.reports.length === 1 ? "report" : "reports"}</span> : <span className="people-org-count">No reports</span>}
        </summary>
        <PeopleLink className="people-org-profile-link" to={`/people/${node.person.id}`}>View profile</PeopleLink>
        {hasReports ? <ul className="people-org-children" data-flat={flat ? "" : undefined}>{node.reports.map((report) => <OrgBranch key={report.person.id} node={report} depth={depth + 1} />)}</ul> : null}
      </details>
    </li>
  );
}


function messageFor(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}
