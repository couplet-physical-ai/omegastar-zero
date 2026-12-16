import { lazy, Suspense } from "react";

import { NotificationSettings } from "../notifications/NotificationSettings";
import { isEnabled } from "../shell/nav";
import { useRouter } from "../shell/router";
import { useSession } from "../shell/session";
import { PageHeader, Spinner, Tabs } from "../ui";
import { About } from "./About";
import { ApiKeys } from "./ApiKeys";
import { Modules } from "./Modules";
import { Security } from "./Security";
import { Server } from "./Server";
import { SidebarSettings } from "./Sidebar";

const ProxmoxSettings = lazy(() => import("../modules/proxmox/settings"));

const TABS = [
  { id: "keys", label: "My API keys", admin: false },
  { id: "security", label: "Security", admin: false },
  { id: "notifications", label: "Notifications", admin: false },
  { id: "sidebar", label: "Sidebar", admin: false },
  { id: "modules", label: "Modules", admin: true },
  { id: "sidebar-default", label: "Default sidebar", admin: true },
  { id: "server", label: "Server", admin: true },
  { id: "proxmox", label: "Proxmox", admin: true },
  { id: "about", label: "About", admin: false },
] as const;

export default function Settings() {
  const { path, navigate } = useRouter();
  const { isAdmin, modules } = useSession();
  const tabs = TABS.filter((tab) => (isAdmin || !tab.admin) && (tab.id !== "proxmox" || isEnabled(modules, "proxmox")));
  const wanted = path.split("/")[2] ?? "";
  const tab = tabs.find((entry) => entry.id === wanted)?.id ?? "keys";
  return (
    <section className="page">
      <PageHeader title="Settings" />
      <Tabs tabs={tabs} value={tab} onChange={(id) => navigate(`/settings/${id}`)} label="Settings sections" />
      <div className="settings__panel" role="tabpanel">
        {tab === "keys" ? (
          <ApiKeys />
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
