// Query parameters of the `tasks.*` operations, read by core's serde layer as serde_urlencoded reads them.

import { z } from "zod";

import { bool, serde, string, u32, uuid } from "../../core/index.ts";
import { PRIORITIES, type Priority } from "./model.ts";

/** A `Uuid`: any form the uuid crate reads, written lower-case and hyphenated as Rust's `Uuid` displays it. */
export const UuidSchema = uuid();

/** A unit enum with `rename_all`: one of `variants`, exactly as spelled. */
function variant<const T extends string>(variants: readonly T[], name: string) {
  return serde(z.enum(variants as unknown as [T, ...T[]]), { name });
}

/** The doc comment of every `cursor` parameter. */
const NEXT_CURSOR = "`next_cursor` of the previous page.";

/** `?limit=&cursor=` */
export interface PageQuery {
  /** At most 200; 50 when left out. */
  limit?: number | null;
  /** `next_cursor` of the previous page. */
  cursor?: string | null;
}

export const PageQuerySchema = serde(
  z.object({
    limit: u32().nullish().describe("At most 200; 50 when left out."),
    cursor: string().nullish().describe(NEXT_CURSOR),
  }),
  { name: "PageQuery" },
);

/** `ListQuery`'s fields as a list slices by them: `limit` and `cursor`. */
export interface PageList {
  limit: number | null;
  cursor: string | null;
}

export function pageQueryList(query: PageQuery): PageList {
  return { limit: query.limit ?? null, cursor: query.cursor ?? null };
}

/** `?workspace=&archived=&limit=&cursor=` */
export interface ProjectsQuery {
  /** From `tasks.workspaces`; the one workspace when left out. */
  workspace?: string | null;
  /** `true` lists only archived projects, `false` only the others; both when left out. */
  archived?: boolean | null;
  limit?: number | null;
  /** `next_cursor` of the previous page. */
  cursor?: string | null;
}

export const ProjectsQuerySchema = serde(
  z.object({
    workspace: string().nullish().describe("From `tasks.workspaces`; the one workspace when left out."),
    archived: bool()
      .nullish()
      .describe("`true` lists only archived projects, `false` only the others; both when left out."),
    limit: u32().nullish(),
    cursor: string().nullish().describe(NEXT_CURSOR),
  }),
  { name: "ProjectsQuery" },
);

/** What `tasks.list` sorts by. */
export type TaskSort = "created_at" | "priority" | "due_date" | "position" | "title" | "number";

export const TASK_SORTS: readonly TaskSort[] = ["created_at", "priority", "due_date", "position", "title", "number"];

export function taskSortEngine(sort: TaskSort): string {
  switch (sort) {
    case "created_at":
      return "createdAt";
    case "priority":
      return "priority";
    case "due_date":
      return "dueDate";
    case "position":
      return "position";
    case "title":
      return "title";
    case "number":
      return "number";
  }
}

export type SortOrder = "asc" | "desc";

export const SORT_ORDERS: readonly SortOrder[] = ["asc", "desc"];

export function sortOrderEngine(order: SortOrder): string {
  return order;
}

export const TaskSortSchema = variant(TASK_SORTS, "TaskSort").describe("What `tasks.list` sorts by.");
export const SortOrderSchema = variant(SORT_ORDERS, "SortOrder");
export const PrioritySchema = variant(PRIORITIES, "Priority").describe("How urgent a task is.");

const NO_PARAM_DESCRIPTION = { param: { description: undefined } };

/** `?status=&priority=&assignee_id=&due_before=&due_after=&sort=&order=&limit=&cursor=` */
export interface TasksQuery {
  /** A status id, such as `in-progress`. */
  status?: string | null;
  priority?: Priority | null;
  /** Only tasks assigned to this person. */
  assignee_id?: string | null;
  /** Only tasks due before this day, `YYYY-MM-DD`. */
  due_before?: string | null;
  /** Only tasks due after this day, `YYYY-MM-DD`. */
  due_after?: string | null;
  sort?: TaskSort | null;
  order?: SortOrder | null;
  /** At most 100. */
  limit?: number | null;
  /** `next_cursor` of the previous page. */
  cursor?: string | null;
}

export const TasksQuerySchema = serde(
  z.object({
    status: string().nullish().describe("A status id, such as `in-progress`."),
    // utoipa wrote no parameter description for `priority` and `sort`, though their types have one.
    priority: PrioritySchema.meta(NO_PARAM_DESCRIPTION).nullish(),
    assignee_id: UuidSchema.nullish().describe("Only tasks assigned to this person."),
    due_before: string().nullish().describe("Only tasks due before this day, `YYYY-MM-DD`."),
    due_after: string().nullish().describe("Only tasks due after this day, `YYYY-MM-DD`."),
    sort: TaskSortSchema.meta(NO_PARAM_DESCRIPTION).nullish(),
    order: SortOrderSchema.nullish(),
    limit: u32().nullish().describe("At most 100."),
    cursor: string().nullish().describe(NEXT_CURSOR),
  }),
  { name: "TasksQuery" },
);

/** `?q=&project=&limit=` */
export interface SearchQuery {
  /** Words in the title or description. */
  q: string;
  /** Only this project, by id or key. */
  project?: string | null;
  /** At most 50; 20 when left out. */
  limit?: number | null;
}

export const SearchQuerySchema = serde(
  z.object({
    q: string().describe("Words in the title or description."),
    project: string().nullish().describe("Only this project, by id or key."),
    limit: u32().nullish().describe("At most 50; 20 when left out."),
  }),
  { name: "SearchQuery" },
);

// Each schema's output is its query type.
const schemaTypes: [
  z.ZodType<PageQuery, unknown>,
  z.ZodType<ProjectsQuery, unknown>,
  z.ZodType<TasksQuery, unknown>,
  z.ZodType<SearchQuery, unknown>,
] = [PageQuerySchema, ProjectsQuerySchema, TasksQuerySchema, SearchQuerySchema];
void schemaTypes;
