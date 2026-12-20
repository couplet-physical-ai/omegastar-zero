import { lazy, Suspense } from "react";

import { NotificationSettings } from "../notifications/NotificationSettings";
import { isEnabled, serviceHolds } from "../shell/nav";
import { useRouter } from "../shell/router";
import { useSession } from "../shell/session";
import { NoAccess, PageHeader, Spinner, Tabs } from "../ui";
import { useCan } from "../ui/form/create";
import { About } from "./About";
import { ApiKeys } from "./ApiKeys";
import { AuditLog } from "./AuditLog";
import { ConnectAgent } from "./ConnectAgent";
import { Modules } from "./Modules";
import { Security } from "./Security";
import { Server } from "./Server";
import { SidebarSettings } from "./Sidebar";

const ProxmoxSettings = lazy(() => import("../modules/proxmox/settings"));

const TABS = [
  { id: "keys", label: "My API keys", admin: false },
  { id: "agent", label: "Connect an agent", admin: false },
  { id: "security", label: "Security", admin: false },
  { id: "notifications", label: "Notifications", admin: false },
  { id: "sidebar", label: "Sidebar", admin: false },
  { id: "modules", label: "Modules", admin: true },
  { id: "sidebar-default", label: "Default sidebar", admin: true },
  { id: "server", label: "Server", admin: true },
  { id: "proxmox", label: "Proxmox", admin: true },
  { id: "audit", label: "Audit log", admin: false },
  { id: "about", label: "About", admin: false },
] as const;

export default function Settings() {
  const { path, navigate } = useRouter();
  const { isAdmin, modules } = useSession();
  const can = useCan();
  const tabs = TABS.filter(
    (tab) =>
      (isAdmin || !tab.admin) && (tab.id !== "proxmox" || isEnabled(modules, "proxmox")) && (tab.id !== "audit" || (can("audit:read") && !serviceHolds(modules, "audit"))),
  );
  const wanted = path.split("/")[2] ?? "";
  // An admin tab, or the audit log without audit:read, says who to ask; an unknown tab opens My API keys.
  const denied = tabs.some((entry) => entry.id === wanted) ? undefined : TABS.find((entry) => entry.id === wanted && ((entry.admin && !isAdmin) || entry.id === "audit"));
  const tab = denied ? "" : (tabs.find((entry) => entry.id === wanted)?.id ?? "keys");
  return (
    <section className="page">
      <PageHeader title="Settings" />
      <Tabs tabs={tabs} value={tab} onChange={(id) => navigate(`/settings/${id}`)} label="Settings sections" />
      <div className="settings__panel" role="tabpanel">
        {denied ? (
          denied.id === "audit" ? (
            <NoAccess bare title={denied.label} what="access to the audit log" permission="permission to read the audit log" />
          ) : (
            <NoAccess bare title={denied.label} what="access to these settings" permission="the admin role" />
          )
        ) : tab === "keys" ? (
          <ApiKeys />
        ) : tab === "agent" ? (
          <ConnectAgent />
        ) : tab === "security" ? (
          <Security />
        ) : tab === "notifications" ? (
          <NotificationSettings />
        ) : tab === "sidebar" ? (
          <SidebarSettings key="personal" scope="personal" />
        ) : tab === "sidebar-default" ? (
          <SidebarSettings key="default" scope="default" />
        ) : tab === "modules" ? (
          <Modules />
        ) : tab === "about" ? (
          <About />
        ) : tab === "audit" ? (
          <AuditLog />
        ) : tab === "proxmox" ? (
          <Suspense fallback={<Spinner />}>
            <ProxmoxSettings />
          </Suspense>
        ) : (
          <Server />
        )}
      </div>
    </section>
  );
}
