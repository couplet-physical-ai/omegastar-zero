import { useEffect, useState, type ReactNode } from "react";

import { api } from "../../api/client";
import { moduleIcon } from "../../shell/nav";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { useGate } from "../../shell/gate";
import { Button, EmptyState, ModuleNotReady, NoAccess, PageHeader, Tabs, holds, useToast } from "../../ui";
import { AdminPanel, retryText } from "./Admin";
import { BASE, crm, errorText, type CrmStatus, type EngineState } from "./api";
import "./crm.css";
import { DealBoard } from "./deals";
import { HealthContext } from "./health";
import { RecordList } from "./lists";

/** How often an installing or unreachable CRM is asked again; tests shorten it. */
export const readyTiming = { retryMs: 5000 };

const ICON = moduleIcon("crm");

const TABS = [
  { id: "deals", label: "Deals" },
  { id: "companies", label: "Companies" },
  { id: "people", label: "People" },
];

const TAB_IDS = ["deals", "companies", "people", "admin"];

/** The tab a path names: /crm is deals, and null means a segment that is no tab. */
function tabOf(path: string): string | null {
  const [, root, segment] = path.split("/");
  if (root !== "crm") return null;
  return segment === undefined || segment === "" ? "deals" : TAB_IDS.includes(segment) ? segment : null;
}

const tabPath = (id: string) => `/crm/${id}`;

function Frame({ children }: { children: ReactNode }) {
  return (
    <section className="page crm">
      <PageHeader title="CRM" />
      {children}
    </section>
  );
}

const ABOUT = "Companies, people and deals.";

/** The page while the engine is not ready: not installed, installing, failed, or not answering. */
function NotReady({ status, admin, onChanged }: { status: CrmStatus; admin: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function install() {
    setBusy(true);
    try {
      await api.post(`${BASE}/admin/install`);
      onChanged();
    } catch (e) {
      toast({ message: "Could not install CRM", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  const failed = Boolean(status.error);
  const state = status.state === "unreachable" ? "down" : status.state === "installing" ? "installing" : "not_installed";
  const note = failed
    ? admin
      ? `The last install failed: ${status.error}. ${retryText(status)}`
      : undefined
    : status.state === "off" && admin
      ? "It needs about 2.5 GB more memory."
      : status.state === "installing"
        ? "The first install downloads the CRM engine, so it can take a few minutes."
        : undefined;
  const action =
    status.state === "off" || failed
      ? { label: failed ? "Try again" : "Install CRM", busy, onClick: () => void install() }
      : status.state === "unreachable"
        ? { label: "Try again", onClick: onChanged }
        : undefined;
  return <ModuleNotReady title="CRM" about={ABOUT} icon={ICON} className="crm" state={state} admin={admin} action={action} note={note} />;
}

/** CRM: companies, people, deals on a stage board and notes on each, kept by the CRM engine on this server. */
export default function CrmPage() {
  const { me } = useSession();
  const admin = holds(me.permissions, me.roles, "crm:admin");
  // The gate keeps only a marker that this person's last status said ready, never its answer. Every record comes
  // from a fresh request. The fresh status replaces the screen as soon as it answers, with no access or not installed.
  const status = useGate("crm", () => crm.status(), "status", (answer) => answer.state === "ready");
  const { path, navigate } = useRouter();
  const routed = tabOf(path);
  const tab = routed === "admin" && !admin ? "deals" : (routed ?? "deals");
  useEffect(() => {
    if (routed === null || (routed === "admin" && !admin)) navigate(tabPath("deals"), { replace: true });
  }, [routed, admin, navigate]);
  // Until the status answers, the page asks for the records: the status never holds them back.
  const state: EngineState = status.data?.state ?? "ready";
  const current: CrmStatus = status.data ?? { state };
  const waiting = state === "installing" || state === "unreachable" || (state === "off" && Boolean(current.error));
  const reload = status.reload;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(reload, readyTiming.retryMs);
    return () => clearInterval(timer);
  }, [waiting, reload]);

  if (status.error && !status.data) {
    if (status.error.status === 403) return <NoAccess title="CRM" permission="CRM access" className="crm" />;
    return (
      <Frame>
        <EmptyState title="Could not load the CRM" body={errorText(status.error)} action={<Button onClick={reload}>Try again</Button>} />
      </Frame>
    );
  }
  if (state !== "ready") return <NotReady status={current} admin={admin} onChanged={reload} />;
  const tabs = admin ? [...TABS, { id: "admin", label: "Admin" }] : TABS;
  return (
    <Frame>
      <HealthContext.Provider value={{ pending: status.loading, recheck: reload }}>
        <Tabs label="CRM sections" tabs={tabs} value={tab} onChange={(id) => navigate(tabPath(id))} />
        <div role="tabpanel" aria-label={tabs.find((t) => t.id === tab)?.label}>
          {tab === "deals" ? (
            <DealBoard />
          ) : tab === "companies" ? (
            <RecordList key="companies" kind="companies" />
          ) : tab === "admin" && admin ? (
            <AdminPanel status={current} onChanged={reload} />
          ) : (
            <RecordList key="people" kind="people" />
          )}
        </div>
      </HealthContext.Provider>
    </Frame>
  );
}
