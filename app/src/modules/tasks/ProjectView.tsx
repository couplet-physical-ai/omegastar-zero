import { type ReactNode, useEffect, useState } from "react";

import { Button, EmptyState, Kbd, PageHeader, Skeleton, Tabs } from "../../ui";
import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { useSaveTask, useToggleDone } from "./actions";
import { tasksApi } from "./api";
import { Board } from "./Board";
import { usePeople, useTaskChanges, useTasks } from "./data";
import { Filters } from "./Filters";
import { TaskRows, useToday } from "./parts";
import { DeleteProjectDialog, useMayDeleteProjects } from "./Projects";
import { focusQuickAdd, QuickAdd, submitQuickAdd } from "./QuickAdd";
import { LoadError } from "./Screens";
import { applyFilter, assigneesOf, boardColumns, EMPTY_FILTER, type Filter, isFiltering, removeTask, savedView, saveView, upsertTask, type View } from "./state";
import type { Project, Status, Task } from "./types";

interface Loaded {
  project: Project;
  statuses: Status[];
  tasks: Task[];
  complete: boolean;
}

/** One project as a board or a list, with filters and quick add. */
export function ProjectView({ projectId, nav }: { projectId: string; nav?: ReactNode }) {
  const tasksData = useTasks();
  const { me, labels, openTask, statuses: statusesOf, project: known } = tasksData;
  const { navigate } = useRouter();
  const loaded = useLoad<Loaded>(async () => {
    const [project, statuses, tasks] = await Promise.all([
      known(projectId) ? Promise.resolve(known(projectId) as Project) : tasksApi.project(projectId),
      statusesOf(projectId),
      tasksApi.tasks(projectId),
    ]);
    return { project, statuses, tasks: tasks.items, complete: tasks.complete };
  }, projectId);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [source, setSource] = useState(loaded.data);
  const [filter, setFilter] = useState<Filter>(EMPTY_FILTER);
  const [view, setView] = useState<View>(() => {
    const asked = new URLSearchParams(window.location.search).get("view");
    return asked === "list" || asked === "board" ? asked : savedView();
  });
  const [addTo, setAddTo] = useState<Status | null>(null);
  const [deleting, setDeleting] = useState(false);
  const mayDelete = useMayDeleteProjects();
  const today = useToday();
  if (loaded.data !== source) {
    setSource(loaded.data);
    if (loaded.data) setTasks(loaded.data.tasks);
  }
  useTaskChanges((change) => {
    if (change.kind === "reload") loaded.reload();
    if (change.kind === "reload" || change.kind === "comments") return;
    setTasks((all) => {
      if (!all) return all;
      if (change.kind === "deleted") return removeTask(all, change.task.id);
      return change.task.project_id === projectId ? upsertTask(all, change.task) : removeTask(all, change.task.id);
    });
  });
  const list = tasks ?? [];
  const statuses = loaded.data?.statuses ?? [];
  const people = usePeople(list.flatMap(assigneesOf));
  const shown = applyFilter(list, filter, me);
  const columns = boardColumns(shown, statuses);
  const save = useSaveTask();
  const toggleDone = useToggleDone();
  const move = (task: Task, status: Status) => void save(task, { status: status.id }, `${task.ref} moved to ${status.name}`);
  const changeView = (next: string) => {
    const chosen: View = next === "list" ? "list" : "board";
    setView(chosen);
    saveView(chosen);
  };
  useEffect(() => {
    if (addTo) focusQuickAdd();
  }, [addTo]);

  if (loaded.error && !loaded.data) {
    return (
      <div className="tasks-screen">
        {nav}
        <LoadError error={loaded.error} retry={loaded.reload} what="this project" />
        <Button variant="ghost" icon="arrowLeft" onClick={() => navigate("/tasks/projects")}>
          All projects
        </Button>
      </div>
    );
  }
  const project = loaded.data?.project ?? known(projectId);

  let body;
  if (!tasks || !loaded.data) {
    body = (
      <div className="tasks-skeleton" aria-busy="true" aria-label="Loading tasks">
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} height={64} />
        ))}
      </div>
    );
  } else if (!statuses.length) {
    body = <EmptyState icon="grid" title="This project has no columns" body="Add a column to the project before adding tasks." />;
  } else if (list.length === 0) {
    body = (
      <EmptyState
        icon="task"
        title="No tasks yet"
        body={
          <>
            Type a title in the field above and press Enter.<span className="tasks-keyhint"> Press N from anywhere on this page to get there.</span>
          </>
        }
        action={<Button icon="plus" onClick={() => submitQuickAdd()}>Add a task</Button>}
      />
    );
  } else if (shown.length === 0 && isFiltering(filter)) {
    body = <EmptyState icon="filter" title="No tasks match" body="Try other words or clear the filters." action={<Button onClick={() => setFilter(EMPTY_FILTER)}>Clear filters</Button>} />;
  } else if (view === "board") {
    body = (
      <>
        <Board
          columns={columns}
          statuses={statuses}
          people={people}
          today={today}
          onOpen={(task) => openTask(task.ref)}
          onMove={move}
          onToggleDone={(task) => toggleDone(task, statuses)}
          onAddTo={setAddTo}
        />
        <p className="tasks-keys" id="tasks-board-keys">
          <Kbd>←</Kbd> <Kbd>↑</Kbd> <Kbd>↓</Kbd> <Kbd>→</Kbd> move between cards · <Kbd>Alt</Kbd> + <Kbd>←</Kbd> <Kbd>→</Kbd> moves a card · <Kbd>Enter</Kbd> opens ·{" "}
          <Kbd>X</Kbd> done
        </p>
      </>
    );
  } else {
    body = (
      <TaskRows
        label="project"
        groups={columns.filter((column) => column.tasks.length).map((column) => ({ id: column.status.id, label: column.status.name, tasks: column.tasks }))}
        onOpen={(task) => openTask(task.ref)}
        onToggleDone={(task) => toggleDone(task, statuses)}
        render={(task) => ({ statuses, people, today, done: statuses.some((status) => status.id === task.status && status.is_final) })}
      />
    );
  }

  return (
    <div className="tasks-screen">
      <PageHeader
        title={
          <>
            <Link className="tasks-crumb" to="/tasks/projects">
              Projects
            </Link>
            <span className="tasks-crumb__sep" aria-hidden="true">
              /
            </span>
            {project?.name ?? "Project"}
          </>
        }
        description={project?.key}
        actions={
          <div className="tasks-screen__actions">
            <Tabs
              label="View"
              value={view}
              onChange={changeView}
              tabs={[
                { id: "board", label: "Board" },
                { id: "list", label: "List" },
              ]}
            />
            {project && mayDelete ? (
              <Button variant="ghost" icon="trash" onClick={() => setDeleting(true)}>
                Delete project
              </Button>
            ) : null}
          </div>
        }
      />
      {nav}
      {project?.description ? <p className="tasks-description">{project.description}</p> : null}
      {statuses.length ? <QuickAdd project={projectId} status={addTo} onClearStatus={() => setAddTo(null)} /> : null}
      {list.length ? <Filters filter={filter} onChange={setFilter} people={people} labels={labels} shown={shown.length} total={list.length} /> : null}
      {loaded.data && !loaded.data.complete ? <p className="tasks-note">This project has more tasks than one screen loads. Search to find the rest.</p> : null}
      {body}
      {deleting && project ? <DeleteProjectDialog project={project} onClose={() => setDeleting(false)} onDeleted={() => navigate("/tasks/projects")} /> : null}
    </div>
  );
}
