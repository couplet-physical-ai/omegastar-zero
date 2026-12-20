import { useEffect, useState } from "react";

import { AdminPage } from "./AdminPage";
import { DirectoryPage } from "./DirectoryPage";
import { EditProfilePage } from "./EditProfilePage";
import { GroupsPage } from "./GroupsPage";
import { NavigationProvider } from "./components";
import { PeopleTabs } from "./nav";
import { OrgChartPage } from "./OrgChartPage";
import { ProfilePage } from "./ProfilePage";
import "./people.css";

export default function PeopleModule() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = (next: string) => {
    window.history.pushState(null, "", next);
    setPath(next);
  };
  const route = path.replace(/^\/people\/?/, "").replace(/\/$/, "");
  const segments = route ? route.split("/") : [];
  const current = segments[0] ?? "";
  const page = renderPage(current, segments);

  return (
    <NavigationProvider navigate={navigate}>
      <section className="people-module">
        <PeopleTabs current={current} path={path} navigate={navigate} />
        <div className="people-route-content">{page}</div>
      </section>
    </NavigationProvider>
  );
}

function renderPage(current: string, segments: string[]) {
  if (!current) return <DirectoryPage />;
  if (current === "org-chart") return <OrgChartPage />;
  if (current === "teams") return <GroupsPage key={current} kind="teams" />;
  if (current === "departments") return <GroupsPage key={current} kind="departments" />;
  if (current === "new") return <AdminPage />;
  if (current === "me" && segments[1] === "edit") return <EditProfilePage />;
  return <ProfilePage id={current} />;
}
