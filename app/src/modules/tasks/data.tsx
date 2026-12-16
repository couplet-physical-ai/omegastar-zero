import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { lookupPerson, type PersonRef } from "../../ui";
import { tasksApi } from "./api";
import type { Label, Project, Status, Task, Workspace } from "./types";

/** A change one screen made that the others showing the same task should follow. */
export type TaskChange = { kind: "saved"; task: Task } | { kind: "deleted"; task: Task };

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
  addLabel: (label: Label) => void;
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
  const statusCache = useRef(new Map<string, Promise<Status[]>>());
  const listeners = useRef(new Set<(change: TaskChange) => void>());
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
      addLabel: (label) => setLabels((all) => [...all.filter((other) => other.id !== label.id), label]),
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
