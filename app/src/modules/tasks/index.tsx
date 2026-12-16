import { useEffect } from "react";

import { type PlatformSpace, usePlatform, usePlatformNav } from "../../platform";
import { isEnabled } from "../../shell/nav";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { Button, EmptyState, PageHeader, Spinner } from "../../ui";

/** The id of the service module that serves Tasks. */
export const TASKS_MODULE = "tasks";

/** The first page the Tasks service contributes: its own space's home, else any entry of a `tasks.` page. */
export function tasksHome(spaces: readonly PlatformSpace[]): string | null {
  const own = spaces.find((space) => space.id === TASKS_MODULE);
  if (own?.path) return own.path;
  for (const space of spaces) {
    const item = space.items.find((entry) => entry.page.startsWith(`${TASKS_MODULE}.`));
    if (item) return item.path;
  }
  return null;
}

/**
 * Tasks lives in a service module. Until a server installs one, this page says so; once it does,
 * the page hands over to the module's own pages.
 */
export default function TasksModule() {
  const { modules, isAdmin } = useSession();
  const { navigate } = useRouter();
  const platform = usePlatform();
  const spaces = usePlatformNav();
  const enabled = isEnabled(modules, TASKS_MODULE);
  const installed = modules?.some((module) => module.id === TASKS_MODULE) ?? false;
  const home = enabled ? tasksHome(spaces) : null;
  useEffect(() => {
    if (home) navigate(home, { replace: true });
  }, [home, navigate]);

  if (modules === null || (enabled && (home || platform.status === "idle" || platform.status === "loading"))) {
    return (
      <div className="shell__loading">
        <Spinner />
      </div>
    );
  }
  const settings = isAdmin ? <Button onClick={() => navigate("/settings/modules")}>Open module settings</Button> : null;
  let state: { title: string; body: string };
  if (enabled) {
    state = { title: "Tasks has no pages yet", body: "The Tasks service is on, but it has not published any pages for you." };
  } else if (installed) {
    state = { title: "Tasks is turned off", body: isAdmin ? "Turn it on in Settings to use it." : "Ask an admin to turn it on." };
  } else {
    state = {
      title: "Tasks is not set up on this server",
      body: isAdmin
        ? "Install the Tasks service module to plan projects and track work here."
        : "Ask an admin to install the Tasks service module.",
    };
  }
  return (
    <section className="page">
      <PageHeader title="Tasks" />
      <EmptyState icon="task" title={state.title} body={state.body} action={settings} />
    </section>
  );
}
