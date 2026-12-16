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

function FirstHost({ admin }: { admin: boolean }) {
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
      <EnrollPanel />
      <button type="button" className="pve-link-btn" aria-expanded={manual} onClick={() => setManual((value) => !value)}>
        {manual ? "Hide the manual form" : "Or add one by hand with an API token"}
      </button>
      {manual ? <ManualForm /> : null}
    </section>
  );
}

function Body({ view, id, admin }: { view: View; id: string | null; admin: boolean }) {
  const overview = useOverview();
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
  if (!overview.data.nodes.length) return <FirstHost admin={admin} />;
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
  const facts = overview.data?.nodes.length
    ? `${overview.data.nodes.length} node${overview.data.nodes.length === 1 ? "" : "s"} in ${overview.data.clusters.length} cluster${overview.data.clusters.length === 1 ? "" : "s"}`
    : null;
  const hasNodes = Boolean(overview.data?.nodes.length);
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
          admin && hasNodes ? (
            <Button icon="plus" onClick={() => setAdding(true)}>
              Add host
            </Button>
          ) : undefined
        }
      />
      {hasNodes ? (
        <>
          <Tabs label="Proxmox views" value={tab} onChange={(next) => navigate(viewPath(next as Exclude<View, "node">))} tabs={TABS} />
          <label className="pve-view-pick">
            <span className="pve-sr">Proxmox view</span>
            <Select value={tab} onChange={(next) => navigate(viewPath(next as Exclude<View, "node">))} options={TABS.map((entry) => ({ value: entry.id, label: entry.label }))} />
          </label>
        </>
      ) : null}
      <div role={hasNodes ? "tabpanel" : undefined} aria-label={hasNodes ? (TABS.find((entry) => entry.id === tab)?.label ?? "Overview") : undefined} className="pve-body">
        <Body view={route.view} id={route.id} admin={admin} />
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
