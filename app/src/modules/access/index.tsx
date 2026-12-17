import { useCallback, useState } from "react";

import { api } from "../../api/client";
import { useAsync } from "../../platform/useAsync";
import { Button, EmptyState, PageHeader, Spinner, StatusDot, Tabs, useToast, type Tab } from "../../ui";
import { GroupsPanel } from "./GroupsPanel";
import { PeoplePanel } from "./PeoplePanel";
import { RolesPanel } from "./RolesPanel";
import type { AccessRole, CurrentUser, PermissionCatalogItem } from "./state";
import "./access.css";

interface Items<T> {
  items: T[];
}

interface AccessData {
  me: CurrentUser;
  catalog: PermissionCatalogItem[];
  roles: AccessRole[];
  denied: boolean;
}

type Section = "roles" | "people" | "groups";

export default function AccessPage() {
  const toast = useToast();
  const [section, setSection] = useState<Section>("roles");
  const [roleOverride, setRoleOverride] = useState<AccessRole[] | null>(null);
  const request = useAsync("access", async (): Promise<AccessData> => {
    const me = await api.get<CurrentUser>("/api/me");
    const hasRead = me.permissions.includes("access:read") || me.permissions.includes("access:admin");
    if (!hasRead) return { me, catalog: [], roles: [], denied: true };
    const [catalog, roles] = await Promise.all([
      api.get<Items<PermissionCatalogItem>>("/api/v1/access/permissions"),
      api.get<Items<AccessRole>>("/api/v1/access/roles"),
    ]);
    return { me, catalog: catalog.items, roles: roles.items, denied: false };
  });

  const refreshRoles = useCallback(async () => {
    const answer = await api.get<Items<AccessRole>>("/api/v1/access/roles");
    setRoleOverride(answer.items);
  }, []);
  const refreshPage = () => {
    setRoleOverride(null);
    request.refresh();
  };
  const reportError = useCallback((message: string) => {
    toast({ message, tone: "error" });
  }, [toast]);

  const data = request.data;
  const me = data?.me ?? null;
  const roles = roleOverride ?? data?.roles ?? [];
  const catalog = data?.catalog ?? [];
  const canAdmin = Boolean(me?.permissions.includes("access:admin"));
  const tabs: Tab[] = [
    { id: "roles", label: "Roles" },
    { id: "people", label: "People & roles" },
    { id: "groups", label: "Groups" },
  ];

  return (
    <section className="page access-page">
      <PageHeader
        title="Access"
        description="Manage roles, people, and group membership."
        actions={<Button onClick={refreshPage} busy={request.loading}>Refresh</Button>}
      />
      {request.loading ? (
        <div className="access-loading access-page-loading"><Spinner label="Loading access settings" /></div>
      ) : request.error ? (
        <div className="access-load-error">
          <StatusDot tone="error" label="Error" />
          <span>Access settings could not be loaded.</span>
          <Button size="sm" onClick={refreshPage}>Try again</Button>
        </div>
      ) : data?.denied ? (
        <EmptyState title="Access is unavailable" body="Your account does not have permission to view these settings." />
      ) : (
        <>
          <Tabs tabs={tabs} value={section} onChange={(value) => setSection(value as Section)} label="Access sections" />
          <div className="access-panel" role="tabpanel">
            {section === "roles" ? (
              <RolesPanel roles={roles} catalog={catalog} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            ) : section === "people" ? (
              <PeoplePanel roles={roles} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            ) : (
              <GroupsPanel roles={roles} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            )}
          </div>
        </>
      )}
    </section>
  );
}
