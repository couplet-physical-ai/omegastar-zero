import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useRouter } from "../../shell/router";
import { isEnabled } from "../../shell/nav";
import { startEarly } from "../../shell/early";
import { useGate } from "../../shell/gate";
import { useSession } from "../../shell/session";
import { Button, EmptyState, NoAccess, PageHeader, Skeleton, Spinner, Tabs } from "../../ui";
import { isNotSetUp, tasksApi } from "./api";
import { TasksProvider } from "./data";
import { focusSearch } from "./Filters";
import { MyTasks } from "./MyTasks";
import { Projects } from "./Projects";
import { ProjectView } from "./ProjectView";
import { focusQuickAdd } from "./QuickAdd";
import { LoadError, NotSetUp } from "./Screens";
import { isTyping } from "./state";
import { TaskPanel } from "./TaskPanel";
import "./tasks.css";

/** The server module that serves Tasks. */
export const TASKS_MODULE = "tasks";

export type TasksRoute = { screen: "mine" } | { screen: "projects" } | { screen: "project"; id: string } | { screen: "task"; ref: string } | { screen: "unknown" };

/** Which screen an app path under `/tasks` shows. A single segment is a task ref, as mention links write it. */
export function tasksRoute(path: string): TasksRoute {
  const rest = path.replace(/^\/tasks\/?/, "").replace(/\/$/, "");
  if (!rest) return { screen: "mine" };
  if (rest === "projects") return { screen: "projects" };
  const project = rest.match(/^projects\/([^/]+)$/);
  if (project?.[1]) return { screen: "project", id: decodeURIComponent(project[1]) };
  if (!rest.includes("/")) return { screen: "task", ref: decodeURIComponent(rest) };
  return { screen: "unknown" };
}

const onNavigate = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  return () => window.removeEventListener("popstate", listener);
};
const readTaskParam = () => new URLSearchParams(window.location.search).get("task");

/** The `?task=` of the address, following every navigation (the router fires `popstate` on each). */
const useTaskParam = (): string | null => useSyncExternalStore(onNavigate, readTaskParam);

const withTask = (ref: string | null): string => {
  const params = new URLSearchParams(window.location.search);
  if (ref) params.set("task", ref);
  else params.delete("task");
  const query = params.toString();
  return `${window.location.pathname}${query ? `?${query}` : ""}`;
};

function TasksApp({ me, isAdmin }: { me: string; isAdmin: boolean }) {
  const { path, navigate } = useRouter();
  const route = tasksRoute(path);
  const taskParam = useTaskParam();
  const [message, setMessage] = useState("");
  const returnFocus = useRef<{ element: Element | null; ref: string } | null>(null);
  const openedHere = useRef(false);
  // The workspace, projects and labels are asked on every visit. When they last answered, the Tasks frame
  // (title, tabs, skeleton rows) paints at once; the screens wait for this visit's answer.
  // My tasks is asked for beside the workspaces instead of after them.
  const mineFirst = route.screen === "mine" || route.screen === "task";
  const boot = useGate(TASKS_MODULE, async () => {
    if (mineFirst) startEarly("tasks/mine", () => tasksApi.mine());
    const workspaces = await tasksApi.workspaces();
    const workspace = workspaces.items[0];
    if (!workspace) return null;
    const [projects, labels] = await Promise.all([tasksApi.projects(workspace.id), tasksApi.labels(workspace.id)]);
    return { workspace, projects: projects.items, labels };
  }, "boot");

  const refInPath = route.screen === "task" ? route.ref : null;
  useEffect(() => {
    if (refInPath) navigate(`/tasks?task=${encodeURIComponent(refInPath)}`, { replace: true });
  }, [refInPath, navigate]);

  const announce = useCallback((text: string) => {
    setMessage("");
    requestAnimationFrame(() => setMessage(text));
  }, []);
  const openTask = useCallback(
    (ref: string) => {
      returnFocus.current = { element: document.activeElement, ref };
      openedHere.current = true;
      navigate(withTask(ref));
    },
    [navigate],
  );
  const closeTask = useCallback(() => {
    if (openedHere.current) {
      openedHere.current = false;
      window.history.back();
    } else {
      navigate(withTask(null), { replace: true });
    }
  }, [navigate]);

  useEffect(() => {
    if (taskParam !== null) return;
    const back = returnFocus.current;
    if (!back) return;
    returnFocus.current = null;
    requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`[data-task-ref="${CSS.escape(back.ref)}"]`);
      if (card) card.focus();
      else if (back.element instanceof HTMLElement && back.element.isConnected) back.element.focus();
    });
  }, [taskParam]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "n" || event.key === "N") {
        if (focusQuickAdd()) event.preventDefault();
      } else if (event.key === "/") {
        if (focusSearch()) event.preventDefault();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const current = route.screen === "mine" || route.screen === "task" ? "mine" : "projects";
  // The screens put these tabs under their page header, which has to come first in the page.
  const nav = (
    <Tabs
      label="Tasks"
      value={current}
      onChange={(next) => navigate(next === "mine" ? "/tasks" : "/tasks/projects")}
      tabs={[
        { id: "mine", label: "My tasks" },
        { id: "projects", label: "Projects" },
      ]}
    />
  );
  if (boot.error && !boot.data) {
    if (isNotSetUp(boot.error)) return <NotSetUp state="engine" isAdmin={isAdmin} retry={boot.reload} />;
    if (boot.error.status === 403) return <NoAccess title="Tasks" permission="Tasks access" />;
    return (
      <section className="tasks-screen">
        <PageHeader title="Tasks" />
        <LoadError error={boot.error} retry={boot.reload} what="Tasks" />
      </section>
    );
  }
  if (boot.data === undefined && boot.kept) {
    return (
      <section className="tasks-module" aria-busy="true">
        <div className="tasks-screen">
          <PageHeader title={route.screen === "projects" ? "Projects" : current === "mine" ? "My tasks" : "Tasks"} />
          {nav}
          <div className="tasks-skeleton" aria-label="Loading Tasks">
            <Skeleton height={36} />
            <Skeleton height={36} />
            <Skeleton height={36} />
          </div>
        </div>
      </section>
    );
  }
  if (boot.data === undefined) {
    return (
      <div className="shell__loading">
        <Spinner label="Loading Tasks" />
      </div>
    );
  }
  if (boot.data === null) {
    return <NotSetUp state="engine" isAdmin={isAdmin} retry={boot.reload} />;
  }

  let screen;
  if (route.screen === "projects") screen = <Projects nav={nav} />;
  else if (route.screen === "project") screen = <ProjectView key={route.id} projectId={route.id} nav={nav} />;
  else if (route.screen === "unknown")
    screen = (
      <div className="tasks-screen">
        <PageHeader title="Tasks" />
        {nav}
        <EmptyState title="Page not found" body="This Tasks address does not match a screen." action={<Button onClick={() => navigate("/tasks")}>My tasks</Button>} />
      </div>
    );
  else screen = <MyTasks nav={nav} />;

  return (
    <TasksProvider me={me} workspace={boot.data.workspace} projects={boot.data.projects} labels={boot.data.labels} openTask={openTask} announce={announce}>
      <section className="tasks-module">
        {screen}
        <div className="ui-visually-hidden" role="status" aria-live="polite">
          {message}
        </div>
      </section>
      {taskParam ? <TaskPanel key={taskParam} taskRef={taskParam} onClose={closeTask} /> : null}
    </TasksProvider>
  );
}

/** Tasks: My tasks, projects as boards or lists, and a task's details, on the server's task engine. */
export default function TasksModule() {
  const { modules, isAdmin, me } = useSession();
  if (modules === null) {
    return (
      <div className="shell__loading">
        <Spinner />
      </div>
    );
  }
  if (!isEnabled(modules, TASKS_MODULE)) {
    const installed = modules.some((module) => module.id === TASKS_MODULE);
    return <NotSetUp state={installed ? "off" : "absent"} isAdmin={isAdmin} />;
  }
  return <TasksApp me={me.id} isAdmin={isAdmin} />;
}
