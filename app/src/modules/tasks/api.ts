import { ApiError, api } from "../../api/client";
import type { Comment, Items, Label, Project, ProjectDraft, Status, Task, TaskDraft, TaskPatch, Workspace } from "./types";

const root = "/api/v1/tasks";
const part = (value: string) => encodeURIComponent(value);

/** The largest page the server gives; the board asks for whole pages. */
export const PAGE_LIMIT = 200;
/** Task lists come in pages of at most 100 whatever `limit` asks; `next_cursor` carries on. */
export const TASK_PAGE_LIMIT = 100;
/** A list stops after this many pages, so a huge project cannot hang the page. */
export const MAX_PAGES = 10;

type Fetch<T> = (cursor: string | undefined) => Promise<Items<T>>;

/** Every item of a paged list, following `next_cursor` up to `MAX_PAGES` pages. */
export async function allPages<T>(fetch: Fetch<T>): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await fetch(cursor);
    items.push(...answer.items);
    if (!answer.next_cursor) return { items, complete: true };
    cursor = answer.next_cursor;
  }
  return { items, complete: false };
}

/** The server runs the Tasks module but its engine is not installed or not reachable yet. */
export const isNotSetUp = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 503 && error.code === "tasks_not_set_up";

const page = (cursor: string | undefined, extra: Record<string, string | undefined> = {}) => ({ limit: PAGE_LIMIT, cursor, ...extra });
const taskPage = (cursor: string | undefined) => ({ limit: TASK_PAGE_LIMIT, cursor });

export const tasksApi = {
  workspaces: () => api.get<Items<Workspace>>(`${root}/workspaces`),
  projects: (workspace: string) =>
    allPages<Project>((cursor) => api.get<Items<Project>>(`${root}/projects`, page(cursor, { workspace }))),
  project: (id: string) => api.get<Project>(`${root}/projects/${part(id)}`),
  createProject: (draft: ProjectDraft) => api.post<Project>(`${root}/projects`, draft),
  /** `tasks.project_delete`: the project and every task in it (tasks:admin). */
  removeProject: (id: string) => api.del<void>(`${root}/projects/${part(id)}`),
  statuses: (project: string) => api.get<Items<Status>>(`${root}/projects/${part(project)}/columns`).then((answer) => answer.items),
  tasks: (project: string) =>
    allPages<Task>((cursor) => api.get<Items<Task>>(`${root}/projects/${part(project)}/tasks`, taskPage(cursor))),
  mine: () => allPages<Task>((cursor) => api.get<Items<Task>>(`${root}/mine`, taskPage(cursor))),
  task: (ref: string) => api.get<Task>(`${root}/items/${part(ref)}`),
  create: (project: string, draft: TaskDraft) => api.post<Task>(`${root}/projects/${part(project)}/tasks`, draft),
  update: (ref: string, patch: TaskPatch) => api.patch<Task>(`${root}/items/${part(ref)}`, patch),
  remove: (ref: string) => api.del<void>(`${root}/items/${part(ref)}`),
  comments: (ref: string) =>
    allPages<Comment>((cursor) => api.get<Items<Comment>>(`${root}/items/${part(ref)}/comments`, page(cursor))).then((answer) => answer.items),
  comment: (ref: string, body: string) => api.post<Comment>(`${root}/items/${part(ref)}/comments`, { body }),
  removeComment: (id: string) => api.del<void>(`${root}/comments/${part(id)}`),
  labels: (workspace: string) => api.get<Items<Label>>(`${root}/workspaces/${part(workspace)}/labels`).then((answer) => answer.items),
  createLabel: (workspace: string, name: string, color: string) =>
    api.post<Label>(`${root}/workspaces/${part(workspace)}/labels`, { name, color }),
  updateLabel: (workspace: string, id: string, patch: { name?: string; color?: string }) =>
    api.patch<Label>(`${root}/workspaces/${part(workspace)}/labels/${part(id)}`, patch),
  /** Deletes the label and takes it off every task. */
  removeLabel: (workspace: string, id: string) => api.del<void>(`${root}/workspaces/${part(workspace)}/labels/${part(id)}`),
  removeLink: (ref: string, link: string) => api.del<void>(`${root}/items/${part(ref)}/links/${part(link)}`),
  /** Follows `GET /events` until the returned function runs: a TaskEvent each, or how many were missed for `lagged`. */
  events: (onData: (data: unknown) => void) => api.events(`${root}/events`, onData),
};
