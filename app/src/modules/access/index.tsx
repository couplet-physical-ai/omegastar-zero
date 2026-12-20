import { useCallback, useState } from "react";

import { api } from "../../api/client";
import { useAsync } from "../../platform/useAsync";
import { useSession } from "../../shell/session";
import { Button, NoAccess, PageHeader, Spinner, StatusDot, Tabs, useToast, type Tab } from "../../ui";
import { GroupsPanel } from "./GroupsPanel";
import { PeoplePanel } from "./PeoplePanel";
import { RolesPanel } from "./RolesPanel";
import { knowModuleNames, type AccessRole, type CurrentUser, type PermissionCatalogItem } from "./state";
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

/** What Access does, in the line under its title. */
const ABOUT = "Manage roles, people, and group membership.";

export default function AccessPage() {
  const toast = useToast();
  const [section, setSection] = useState<Section>("roles");
  const [roleOverride, setRoleOverride] = useState<AccessRole[] | null>(null);
  // The signed-in person comes from the session, so the reads below start at once.
  const { me: signedIn } = useSession();
  const request = useAsync("access", async (): Promise<AccessData> => {
    const me: CurrentUser = signedIn;
    const hasRead = me.permissions.includes("access:read") || me.permissions.includes("access:admin");
    if (!hasRead) return { me, catalog: [], roles: [], denied: true };
    const [catalog, roles, modules] = await Promise.all([
      api.get<Items<PermissionCatalogItem>>("/api/v1/access/permissions"),
      api.get<Items<AccessRole>>("/api/v1/access/roles"),
      // Service modules' own names label their permissions; without them the id stands in.
      api.get<Items<{ id: string; name: string; kind?: string }>>("/api/modules").catch(() => ({ items: [] })),
    ]);
    knowModuleNames(modules.items);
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

  if (data?.denied) return <NoAccess title="Access" about={ABOUT} what="access to roles and people" permission="permission to see roles and people" className="access-page" />;

  return (
    <section className="page access-page">
      <PageHeader
        title="Access"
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
      ) : (
        <>
          <Tabs tabs={tabs} value={section} onChange={(value) => setSection(value as Section)} label="Access sections" />
          <div className="access-panel" role="tabpanel">
            {section === "roles" ? (
              <RolesPanel roles={roles} catalog={catalog} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            ) : section === "people" ? (
              <PeoplePanel roles={roles} catalog={catalog} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            ) : (
              <GroupsPanel roles={roles} canAdmin={canAdmin} onRolesChanged={refreshRoles} onError={reportError} />
            )}
          </div>
        </>
      )}
    </section>
  );
}
