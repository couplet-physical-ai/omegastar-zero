import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { lookupPerson, type PersonRef } from "../../ui";
import { tasksApi } from "./api";
import type { Label, Project, Status, Task, TaskEvent, Workspace } from "./types";

/**
 * A change the screens showing the same task should follow: made on another screen, or by someone else (the event stream).
 * `comments`: a task's comments changed. `reload`: the stream missed changes, so everything on screen loads again.
 */
export type TaskChange =
  | { kind: "saved"; task: Task }
  | { kind: "deleted"; task: Pick<Task, "id"> }
  | { kind: "comments"; taskId: string }
  | { kind: "reload" };

const isTaskEvent = (data: unknown): data is TaskEvent =>
  typeof data === "object" && data !== null && typeof (data as { kind?: unknown }).kind === "string";

/** What a stream event means for the screens, and whether the project and label lists load again. */
export function readEvent(data: unknown): { change: TaskChange | "fetch" | null; lists: boolean } {
  if (!isTaskEvent(data)) return { change: { kind: "reload" }, lists: true };
  const [object, verb] = data.kind.split(".");
  if (object === "task" && data.task_id) return { change: verb === "deleted" ? { kind: "deleted", task: { id: data.task_id } } : "fetch", lists: false };
  if (object === "comment" && data.task_id) return { change: { kind: "comments", taskId: data.task_id }, lists: false };
  // A renamed or deleted label changes the tasks that carry it.
  if (object === "label" && verb !== "created") return { change: { kind: "reload" }, lists: true };
  return { change: null, lists: object === "project" || object === "label" };
}

export interface TasksData {
  me: string;
  workspace: Workspace;
  projects: Project[];
  labels: Label[];
  /** The project with `id`, if the list has it. */
  project: (id: string) => Project | undefined;
  /** A project's statuses, asked once per page load. */
  statuses: (project: string) => Promise<Status[]>;
  addProject: (project: Project) => void;
  removeProject: (id: string) => void;
  addLabel: (label: Label) => void;
  removeLabel: (id: string) => void;
  publish: (change: TaskChange) => void;
  subscribe: (listener: (change: TaskChange) => void) => () => void;
  /** Opens a task's panel; the panel gives focus back to the element that had it. */
  openTask: (ref: string) => void;
  /** Says `message` to screen readers. */
  announce: (message: string) => void;
}

const TasksContext = createContext<TasksData | null>(null);

export function useTasks(): TasksData {
  const value = useContext(TasksContext);
  if (!value) throw new Error("useTasks outside TasksProvider");
  return value;
}

export function TasksProvider({
  me,
  workspace,
  projects: initialProjects,
  labels: initialLabels,
  openTask,
  announce,
  children,
}: {
  me: string;
  workspace: Workspace;
  projects: Project[];
  labels: Label[];
  openTask: (ref: string) => void;
  announce: (message: string) => void;
  children: ReactNode;
}) {
  const [projects, setProjects] = useState(initialProjects);
  const [labels, setLabels] = useState(initialLabels);
  // Tasks opens again from the lists it had, and takes the fresh ones when they come.
  const [given, setGiven] = useState({ projects: initialProjects, labels: initialLabels });
  if (given.projects !== initialProjects || given.labels !== initialLabels) {
    setGiven({ projects: initialProjects, labels: initialLabels });
    if (given.projects !== initialProjects) setProjects(initialProjects);
    if (given.labels !== initialLabels) setLabels(initialLabels);
  }
  const statusCache = useRef(new Map<string, Promise<Status[]>>());
  const listeners = useRef(new Set<(change: TaskChange) => void>());
  useEffect(() => {
    const tell = (change: TaskChange) => {
      for (const listener of listeners.current) listener(change);
    };
    return tasksApi.events((data) => {
      const { change, lists } = readEvent(data);
      if (lists) {
        void tasksApi.projects(workspace.id).then((answer) => setProjects(answer.items), () => undefined);
        void tasksApi.labels(workspace.id).then(setLabels, () => undefined);
      }
      if (change === "fetch" && isTaskEvent(data) && data.task_id) {
        void tasksApi.task(data.task_id).then((task) => tell({ kind: "saved", task }), () => undefined);
      } else if (change && change !== "fetch") {
        tell(change);
      }
    });
  }, [workspace.id]);
  const statuses = useCallback((project: string) => {
    let found = statusCache.current.get(project);
    if (!found) {
      found = tasksApi.statuses(project);
      found.catch(() => statusCache.current.delete(project));
      statusCache.current.set(project, found);
    }
    return found;
  }, []);
  const value = useMemo<TasksData>(
    () => ({
      me,
      workspace,
      projects,
      labels,
      project: (id) => projects.find((project) => project.id === id),
      statuses,
      addProject: (project) => setProjects((all) => [...all.filter((other) => other.id !== project.id), project]),
      removeProject: (id) => setProjects((all) => all.filter((other) => other.id !== id)),
      addLabel: (label) => setLabels((all) => [...all.filter((other) => other.id !== label.id), label]),
      removeLabel: (id) => setLabels((all) => all.filter((other) => other.id !== id)),
      publish: (change) => {
        for (const listener of listeners.current) listener(change);
      },
      subscribe: (listener) => {
        listeners.current.add(listener);
        return () => listeners.current.delete(listener);
      },
      openTask,
      announce,
    }),
    [me, workspace, projects, labels, statuses, openTask, announce],
  );
  return <TasksContext.Provider value={value}>{children}</TasksContext.Provider>;
}

/** Follows changes made elsewhere (the panel, quick add) to a screen's own task list. */
export function useTaskChanges(listener: (change: TaskChange) => void) {
  const { subscribe } = useTasks();
  const latest = useRef(listener);
  useEffect(() => {
    latest.current = listener;
  });
  useEffect(() => subscribe((change) => latest.current(change)), [subscribe]);
}

/** The people behind `ids`, looked up in the directory; unknown ids are left out. */
export function usePeople(ids: readonly string[]): ReadonlyMap<string, PersonRef> {
  const [people, setPeople] = useState<ReadonlyMap<string, PersonRef>>(() => new Map());
  const key = [...new Set(ids)].toSorted().join(",");
  useEffect(() => {
    let live = true;
    const wanted = key ? key.split(",") : [];
    void Promise.all(wanted.map((id) => lookupPerson(id))).then((found) => {
      if (!live) return;
      setPeople(new Map(found.flatMap((person) => (person ? [[person.id, person] as const] : []))));
    });
    return () => {
      live = false;
    };
  }, [key]);
  return people;
}
