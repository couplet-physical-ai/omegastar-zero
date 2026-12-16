import { useState } from "react";

import { ApiError } from "../../api/client";
import { isEnabled } from "../../shell/nav";
import { Link, useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { Button, EmptyState, PageHeader, Select, Skeleton, Tabs } from "../../ui";
import { errorText, PveProvider, useOverview } from "./data";
import { GuestsView } from "./Guests";
import { AddHostDialog, EnrollPanel, ManualForm } from "./Hosts";
import { NodeView } from "./NodeDetail";
import { OverviewView } from "./Overview";
import { LiveState, LoadError } from "./parts";
import { parseRoute, PVE_PATH, type View, viewPath } from "./routes";
import { StorageView } from "./Storage";
import type { Overview } from "./types";
import { TasksView } from "./Tasks";
import "./proxmox.css";

/** The id of the server module that serves these pages. */
export const PVE_MODULE = "proxmox";

const TABS: ReadonlyArray<{ id: Exclude<View, "node">; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "guests", label: "Guests" },
  { id: "storage", label: "Storage" },
  { id: "tasks", label: "Tasks" },
];

export function useCanAdmin(): boolean {
  const { me, isAdmin } = useSession();
  return isAdmin || me.permissions.includes("proxmox:admin");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `11 nodes in 2 clusters and 2 standalone hosts`. */
export function fleetFacts(overview: Overview): string {
  const clusters = overview.clusters.filter((cluster) => !(cluster.standalone ?? cluster.nodes_total <= 1)).length;
  const alone = overview.clusters.length - clusters;
  const parts = [clusters ? `in ${plural(clusters, "cluster")}` : null, alone ? `${clusters ? "and " : ""}${plural(alone, "standalone host")}` : null].filter(Boolean);
  if (!clusters) return plural(alone, "standalone host");
  return `${plural(overview.nodes.length, "node")} ${parts.join(" ")}`;
}

function FirstHost({ admin, onAdded, onDone }: { admin: boolean; onAdded?: () => void; onDone?: (() => void) | null }) {
  const [manual, setManual] = useState(false);
  if (!admin) {
    return <EmptyState icon="server" title="No Proxmox hosts yet" body="An admin adds a host with one command on it. Its nodes, guests and storage show up here a few seconds later." />;
  }
  return (
    <section className="pve-first" aria-labelledby="pve-first-title">
      <span className="ui-empty__icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01" />
        </svg>
      </span>
      <h2 className="pve-first__title" id="pve-first-title">
        Add your first Proxmox host
      </h2>
      <EnrollPanel onAdded={onAdded} />
      {onDone ? (
        <Button variant="primary" onClick={onDone}>
          See the overview
        </Button>
      ) : (
        <>
          <button type="button" className="pve-link-btn" aria-expanded={manual} onClick={() => setManual((value) => !value)}>
            {manual ? "Hide the manual form" : "Or add one by hand with an API token"}
          </button>
          {manual ? <ManualForm onAdded={onAdded} /> : null}
        </>
      )}
    </section>
  );
}

function Body({ view, id, admin, onWelcomeDone }: { view: View; id: string | null; admin: boolean; onWelcomeDone: () => void }) {
  const overview = useOverview();
  // a first host stays on the welcome card until its "Added" line has been seen
  const [welcome, setWelcome] = useState<"idle" | "empty" | "added">("idle");
  const empty = overview.data !== undefined && overview.data.nodes.length === 0;
  if (empty && welcome === "idle") setWelcome("empty");
  if (overview.error && !overview.data) {
    if (overview.error instanceof ApiError && overview.error.status === 403) {
      return <EmptyState icon="lock" title="You cannot see Proxmox yet" body="Ask an admin for the Proxmox read permission in Access." />;
    }
    return <LoadError text={errorText(overview.error)} onRetry={() => void overview.refetch()} />;
  }
  if (!overview.data) {
    return (
      <div className="pve-stack" aria-busy="true" aria-label="Loading Proxmox">
        <Skeleton height={44} />
        <Skeleton height={36} />
        <Skeleton height={360} />
      </div>
    );
  }
  if (empty || welcome !== "idle") {
    return <FirstHost admin={admin} onAdded={() => setWelcome("added")} onDone={
          welcome === "added" && !empty
            ? () => {
                setWelcome("idle");
                onWelcomeDone();
              }
            : null
        } />;
  }
  if (view === "node" && id) return <NodeView key={id} id={id} />;
  if (view === "guests") return <GuestsView />;
  if (view === "storage") return <StorageView id={id} />;
  if (view === "tasks") return <TasksView />;
  return <OverviewView overview={overview.data} />;
}

function Page() {
  const { path, navigate } = useRouter();
  const route = parseRoute(path);
  const admin = useCanAdmin();
  const [adding, setAdding] = useState(false);
  const overview = useOverview();
  const tab = route.view === "node" ? "overview" : route.view;
  const nodeName = route.view === "node" && route.id ? route.id.slice(route.id.lastIndexOf("/") + 1) : null;
  const facts = overview.data?.nodes.length ? fleetFacts(overview.data) : null;
  const hasNodes = Boolean(overview.data?.nodes.length);
  const [firstRun, setFirstRun] = useState(false);
  if (overview.data && !hasNodes && !firstRun) setFirstRun(true);
  const chrome = hasNodes && !firstRun;
  return (
    <section className="page pve-page">
      <PageHeader
        title={
          nodeName ? (
            <span className="pve-trail">
              <Link to={PVE_PATH}>Proxmox</Link>
              <span className="pve-trail__sep" aria-hidden="true">
                /
              </span>
              <span>{nodeName}</span>
            </span>
          ) : (
            "Proxmox"
          )
        }
        description={
          hasNodes ? (
            <span className="pve-sub">
              {facts ? <span>{facts}</span> : null}
              <LiveState />
            </span>
          ) : undefined
        }
        actions={
          admin && chrome ? (
            <Button icon="plus" onClick={() => setAdding(true)}>
              Add host
            </Button>
          ) : undefined
        }
      />
      {chrome ? (
        <>
          <Tabs label="Proxmox views" value={tab} onChange={(next) => navigate(viewPath(next as Exclude<View, "node">))} tabs={TABS} />
          <label className="pve-view-pick">
            <span className="pve-sr">Proxmox view</span>
            <Select value={tab} onChange={(next) => navigate(viewPath(next as Exclude<View, "node">))} options={TABS.map((entry) => ({ value: entry.id, label: entry.label }))} />
          </label>
        </>
      ) : null}
      <div role={chrome ? "tabpanel" : undefined} aria-label={chrome ? (TABS.find((entry) => entry.id === tab)?.label ?? "Overview") : undefined} className="pve-body">
        <Body view={route.view} id={route.id} admin={admin} onWelcomeDone={() => setFirstRun(false)} />
      </div>
      <AddHostDialog open={adding} onClose={() => setAdding(false)} />
    </section>
  );
}

/** Proxmox: live health of every enrolled Proxmox host, their guests, storage and tasks. */
export default function ProxmoxPage() {
  const { modules, isAdmin } = useSession();
  const known = modules !== null;
  const installed = known ? modules.some((module) => module.id === PVE_MODULE) : true;
  const enabled = known ? isEnabled(modules, PVE_MODULE) : true;
  if (!installed || !enabled) {
    return (
      <section className="page pve-page">
        <PageHeader title="Proxmox" />
        <EmptyState
          icon="server"
          title={installed ? "Proxmox monitoring is turned off" : "Proxmox monitoring is not on this server"}
          body={installed ? "An admin can turn the Proxmox module on in Settings › Modules." : "This server's version has no Proxmox module yet. Update the server to add it."}
          action={installed && isAdmin ? <Link to="/settings/modules">Open Settings › Modules</Link> : undefined}
        />
      </section>
    );
  }
  return (
    <PveProvider>
      <Page />
    </PveProvider>
  );
}
