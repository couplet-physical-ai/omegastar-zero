import { type ReactNode, useEffect, useState } from "react";

import { Button, Checkbox, EmptyState, PageHeader, Skeleton } from "../../ui";
import { useRouter } from "../../shell/router";
import { takeEarly } from "../../shell/early";
import { useLoad } from "../../shell/useLoad";
import { useToggleDone } from "./actions";
import { tasksApi } from "./api";
import { usePeople, useTaskChanges, useTasks } from "./data";
import { Filters } from "./Filters";
import { TaskRows, useToday } from "./parts";
import { QuickAdd } from "./QuickAdd";
import { LoadError } from "./Screens";
import { applyFilter, assigneesOf, EMPTY_FILTER, type Filter, isAssigned, isDone, isFiltering, myTaskGroups, removeTask, upsertTask } from "./state";
import type { Status, Task } from "./types";

/** Statuses of every project in `tasks`, keyed by project id. */
function useStatusesOf(tasks: readonly Task[]): ReadonlyMap<string, Status[]> {
  const { statuses } = useTasks();
  const [known, setKnown] = useState<ReadonlyMap<string, Status[]>>(() => new Map());
  const key = [...new Set(tasks.map((task) => task.project_id))].toSorted().join(",");
  useEffect(() => {
    let live = true;
    const ids = key ? key.split(",") : [];
    void Promise.all(ids.map((id) => statuses(id).then((list) => [id, list] as const, () => [id, [] as Status[]] as const))).then(
      (pairs) => live && setKnown(new Map(pairs)),
    );
    return () => {
      live = false;
    };
  }, [key, statuses]);
  return known;
}

/** Everything assigned to the person, grouped by when it is due. The default Tasks screen. */
export function MyTasks({ nav }: { nav?: ReactNode } = {}) {
  const { me, projects, labels, project, openTask } = useTasks();
  const { navigate } = useRouter();
  const loaded = useLoad(() => takeEarly("tasks/mine", () => tasksApi.mine()), "mine");
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [source, setSource] = useState(loaded.data);
  const [filter, setFilter] = useState<Filter>(EMPTY_FILTER);
  const [withDone, setWithDone] = useState(false);
  const today = useToday();
  if (loaded.data !== source) {
    setSource(loaded.data);
    if (loaded.data) setTasks(loaded.data.items);
  }
  useTaskChanges((change) => {
    if (change.kind === "reload") loaded.reload();
    if (change.kind === "reload" || change.kind === "comments") return;
    setTasks((all) => {
      if (!all) return all;
      if (change.kind === "deleted") return removeTask(all, change.task.id);
      const listed = all.some((task) => task.id === change.task.id);
      return listed || isAssigned(change.task, me) ? upsertTask(all, change.task) : all;
    });
  });
  const list = tasks ?? [];
  const statusesOf = useStatusesOf(list);
  const people = usePeople(list.flatMap(assigneesOf));
  const shown = applyFilter(list, filter, me);
  const done = (task: Task) => isDone(task, statusesOf.get(task.project_id) ?? []);
  const groups = myTaskGroups(shown, today, done, withDone);
  const toggleDone = useToggleDone();
  const openCount = list.filter((task) => !done(task)).length;
  const hasProjects = projects.some((one) => !one.archived);

  let body;
  if (loaded.error && !tasks) {
    body = <LoadError error={loaded.error} retry={loaded.reload} what="your tasks" />;
  } else if (!tasks) {
    body = (
      <div className="tasks-skeleton" aria-busy="true" aria-label="Loading your tasks">
        {[0, 1, 2, 3].map((row) => (
          <Skeleton key={row} height={36} />
        ))}
      </div>
    );
  } else if (!hasProjects) {
    body = (
      <EmptyState
        icon="task"
        title="Start with a project"
        body="Tasks live in projects. Make one for a team or a piece of work, then add tasks to it."
        action={
          <Button variant="primary" icon="plus" onClick={() => navigate("/tasks/projects?new=1")}>
            New project
          </Button>
        }
      />
    );
  } else if (groups.length === 0) {
    body = isFiltering(filter) ? (
      <EmptyState icon="filter" title="No tasks match" body="Try other words or clear the filters." action={<Button onClick={() => setFilter(EMPTY_FILTER)}>Clear filters</Button>} />
    ) : (
      <EmptyState
        icon="check"
        title={list.length ? "All done" : "Nothing on your plate"}
        body={
          list.length ? (
            "Every task assigned to you is done."
          ) : (
            <>
              Tasks assigned to you show up here.<span className="tasks-keyhint"> Press N to add one.</span>
            </>
          )
        }
      />
    );
  } else {
    body = (
      <TaskRows
        label="mine"
        groups={groups}
        onOpen={(task) => openTask(task.ref)}
        onToggleDone={(task) => toggleDone(task, statusesOf.get(task.project_id) ?? [])}
        render={(task) => ({
          statuses: statusesOf.get(task.project_id) ?? [],
          people,
          today,
          projectName: project(task.project_id)?.name,
          done: done(task),
          // Every task here is the person's own: faces show only when they share it.
          showAssignee: assigneesOf(task).length > 1,
        })}
      />
    );
  }

  return (
    <div className="tasks-screen">
      <PageHeader title="My tasks" description={tasks ? `${openCount} open` : undefined} />
      {nav}
      {hasProjects ? <QuickAdd /> : null}
      {tasks && list.length ? (
        <div className="tasks-toolbar">
          <Filters filter={filter} onChange={setFilter} people={people} labels={labels} shown={shown.length} total={list.length} byAssignee={false} />
          <Checkbox className="tasks-toolbar__done" label="Show done" checked={withDone} onChange={setWithDone} />
        </div>
      ) : null}
      {body}
    </div>
  );
}
