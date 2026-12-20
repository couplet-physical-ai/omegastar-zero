/** Wire types of the `tasks.*` operations (contract/tasks.md). People are OMZ person ids. */

export type Priority = "no-priority" | "low" | "medium" | "high" | "urgent";

export interface Workspace {
  id: string;
  name: string;
}

export interface Project {
  id: string;
  /** Short key that prefixes task refs, as in `OPS-12`. */
  key: string;
  name: string;
  icon: string;
  description: string;
  archived: boolean;
  created_at: string;
}

/** A board column. `id` is the status slug that tasks carry. */
export interface Status {
  id: string;
  name: string;
  position: number;
  /** Tasks in a final column count as done. */
  is_final: boolean;
}

export interface Label {
  id: string;
  name: string;
  color: string;
  /** How many tasks carry it: in the workspace's label list and on label writes. */
  task_count?: number;
}

export interface Link {
  id: string;
  url: string;
  title: string;
}

export interface Task {
  id: string;
  ref: string;
  number: number;
  project_id: string;
  title: string;
  /** Markdown; mentions are `@[Name](person:<id>)`. */
  description: string;
  status: string;
  priority: Priority;
  /** The first of `assignee_ids`. */
  assignee_id: string | null;
  /** Everyone the task is assigned to, in order. Servers before 0.3.0 leave it out: read it with `assigneesOf`. */
  assignee_ids?: string[];
  creator_id: string | null;
  start_date: string | null;
  /** `YYYY-MM-DD`. */
  due_date: string | null;
  labels: Label[];
  links: Link[];
  position: number;
  created_at: string;
  updated_at: string;
}

export interface Comment {
  id: string;
  task_id: string;
  author_id: string | null;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

export interface TaskDraft {
  title: string;
  description?: string;
  status?: string;
  priority?: Priority;
  assignee_id?: string | null;
  /** Everyone to assign, in order; `assignee_id` alone assigns just that person. */
  assignee_ids?: string[];
  start_date?: string | null;
  due_date?: string | null;
  label_ids?: string[];
}

/** A change to one task: only the fields present are written; `null` clears. */
export type TaskPatch = Partial<Omit<TaskDraft, "title">> & { title?: string };

/** One event of `GET /api/v1/tasks/events`: what changed, not its new value. */
export interface TaskEvent {
  kind: string;
  project_id: string | null;
  task_id: string | null;
  ref: string | null;
  actor_id: string;
}

export interface ProjectDraft {
  workspace_id: string;
  name: string;
  key: string;
  description?: string;
}
