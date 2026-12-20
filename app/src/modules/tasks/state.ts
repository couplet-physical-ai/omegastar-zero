/** Pure data rules of the Tasks screens: columns, filters, due dates, keyboard moves. */
import { mentionsToPlainText } from "../../ui";
import type { Label, Priority, Status, Task, TaskPatch } from "./types";
import { formatAgo } from "../erp/format";

export interface PriorityInfo {
  id: Priority;
  label: string;
  /** Higher is more urgent. */
  rank: number;
}

export const PRIORITIES: readonly PriorityInfo[] = [
  { id: "urgent", label: "Urgent", rank: 4 },
  { id: "high", label: "High", rank: 3 },
  { id: "medium", label: "Medium", rank: 2 },
  { id: "low", label: "Low", rank: 1 },
  { id: "no-priority", label: "No priority", rank: 0 },
];

export const priorityInfo = (id: Priority): PriorityInfo =>
  PRIORITIES.find((priority) => priority.id === id) ?? { id: "no-priority", label: "No priority", rank: 0 };

/** Statuses in board order. */
export const orderStatuses = (statuses: readonly Status[]): Status[] =>
  statuses.toSorted((a, b) => a.position - b.position || a.name.localeCompare(b.name));

/** Tasks in the order a column shows them: by position, then by number. */
export const orderTasks = (tasks: readonly Task[]): Task[] =>
  tasks.toSorted((a, b) => a.position - b.position || a.number - b.number);

export interface BoardColumn {
  status: Status;
  tasks: Task[];
}

/** One column per status; a task whose status is missing from the project sits in the first column. */
export function boardColumns(tasks: readonly Task[], statuses: readonly Status[]): BoardColumn[] {
  const ordered = orderStatuses(statuses);
  const columns = ordered.map((status) => ({ status, tasks: [] as Task[] }));
  const first = columns[0];
  if (!first) return [];
  for (const task of orderTasks(tasks)) {
    (columns.find((column) => column.status.id === task.status) ?? first).tasks.push(task);
  }
  return columns;
}

/** Whether `task` sits in a final (done) column. Unknown statuses are open. */
export const isDone = (task: Task, statuses: readonly Status[]): boolean =>
  statuses.some((status) => status.id === task.status && status.is_final);

export interface Filter {
  q: string;
  /** `any`, `me`, `none` (unassigned) or a person id. */
  assignee: string;
  priorities: readonly Priority[];
  label: string | null;
}

export const EMPTY_FILTER: Filter = { q: "", assignee: "any", priorities: [], label: null };

/** How many filters are on, search excluded. */
export const activeFilters = (filter: Filter): number =>
  (filter.assignee === "any" ? 0 : 1) + (filter.priorities.length ? 1 : 0) + (filter.label ? 1 : 0);

export const isFiltering = (filter: Filter): boolean => filter.q.trim() !== "" || activeFilters(filter) > 0;

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

/** Whether every word of `q` appears in the task's ref, title or description. */
export function matchesQuery(task: Task, q: string): boolean {
  const wanted = words(q);
  if (!wanted.length) return true;
  const haystack = `${task.ref} ${task.title} ${mentionsToPlainText(task.description)}`.toLowerCase();
  return wanted.every((word) => haystack.includes(word));
}

/** Everyone `task` is assigned to, in order; a server before 0.3.0 sends `assignee_id` alone. */
export const assigneesOf = (task: Pick<Task, "assignee_id" | "assignee_ids">): string[] =>
  task.assignee_ids ?? (task.assignee_id ? [task.assignee_id] : []);

/** Whether `person` is one of the people `task` is assigned to. */
export const isAssigned = (task: Task, person: string): boolean => assigneesOf(task).includes(person);

export function matchesFilter(task: Task, filter: Filter, me: string): boolean {
  if (!matchesQuery(task, filter.q)) return false;
  if (filter.assignee === "me" && !isAssigned(task, me)) return false;
  if (filter.assignee === "none" && assigneesOf(task).length > 0) return false;
  if (!["any", "me", "none"].includes(filter.assignee) && !isAssigned(task, filter.assignee)) return false;
  if (filter.priorities.length && !filter.priorities.includes(task.priority)) return false;
  if (filter.label && !task.labels.some((label) => label.id === filter.label)) return false;
  return true;
}

export const applyFilter = (tasks: readonly Task[], filter: Filter, me: string): Task[] =>
  tasks.filter((task) => matchesFilter(task, filter, me));

/** `date` as a local `YYYY-MM-DD`. */
const pad = (n: number) => String(n).padStart(2, "0");

export function isoDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function utcDay(day: string): number {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Whole days from `from` to `to`, both `YYYY-MM-DD`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((utcDay(to) - utcDay(from)) / 86_400_000);
}

export type DueState = "overdue" | "today" | "soon" | "later";

/** How close a due date is: past, today, within a week, or later. */
export function dueState(due: string | null, today: string): DueState | null {
  if (!due) return null;
  const days = daysBetween(today, due);
  if (days < 0) return "overdue";
  if (days === 0) return "today";
  if (days <= 7) return "soon";
  return "later";
}

/** A due date as people say it: Today, Tomorrow, Yesterday, else the short date. */
export function dueText(due: string, today: string, locale?: string): string {
  const days = daysBetween(today, due);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  const [y = 0, m = 1, d = 1] = due.split("-").map(Number);
  const sameYear = due.slice(0, 4) === today.slice(0, 4);
  return new Date(y, m - 1, d).toLocaleDateString(locale, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

export interface TaskGroup {
  id: "overdue" | "today" | "soon" | "later" | "none" | "done";
  label: string;
  tasks: Task[];
}

const GROUP_LABELS: Record<TaskGroup["id"], string> = {
  overdue: "Overdue",
  today: "Today",
  soon: "Next 7 days",
  later: "Later",
  none: "No due date",
  done: "Done",
};

/** Earliest due first (no date last), then most urgent, then by ref. */
export const byDue = (a: Task, b: Task): number =>
  (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") ||
  priorityInfo(b.priority).rank - priorityInfo(a.priority).rank ||
  a.ref.localeCompare(b.ref, undefined, { numeric: true });

/**
 * My tasks grouped by when they are due, most pressing first. Done tasks go last, in their own group,
 * only when `withDone`. Empty groups are left out. Inside a group: earliest due, then most urgent.
 */
export function myTaskGroups(tasks: readonly Task[], today: string, done: (task: Task) => boolean, withDone = false): TaskGroup[] {
  const order: TaskGroup["id"][] = ["overdue", "today", "soon", "later", "none", "done"];
  const groups = new Map<TaskGroup["id"], Task[]>(order.map((id) => [id, []]));
  for (const task of tasks) {
    if (done(task)) {
      if (withDone) groups.get("done")?.push(task);
      continue;
    }
    groups.get(dueState(task.due_date, today) ?? "none")?.push(task);
  }
  return order
    .map((id) => ({ id, label: GROUP_LABELS[id], tasks: (groups.get(id) ?? []).toSorted(byDue) }))
    .filter((group) => group.tasks.length > 0);
}

export interface GridPoint {
  col: number;
  row: number;
}

/**
 * Where an arrow key moves the focus on a board, given each column's card count.
 * Up and down stay in the column; left and right jump to the nearest column that has cards,
 * keeping the row as far as it can. Home and End go to the column's first and last card.
 * Null when the key does not move.
 */
export function gridMove(lengths: readonly number[], at: GridPoint, key: string): GridPoint | null {
  const length = lengths[at.col] ?? 0;
  if (key === "ArrowDown") return at.row + 1 < length ? { col: at.col, row: at.row + 1 } : null;
  if (key === "ArrowUp") return at.row > 0 ? { col: at.col, row: at.row - 1 } : null;
  if (key === "Home") return length && at.row !== 0 ? { col: at.col, row: 0 } : null;
  if (key === "End") return length && at.row !== length - 1 ? { col: at.col, row: length - 1 } : null;
  if (key !== "ArrowRight" && key !== "ArrowLeft") return null;
  const step = key === "ArrowRight" ? 1 : -1;
  for (let col = at.col + step; col >= 0 && col < lengths.length; col += step) {
    const count = lengths[col] ?? 0;
    if (count > 0) return { col, row: Math.min(at.row, count - 1) };
  }
  return null;
}

/** Where an arrow key moves the focus in a list of `count` rows. Null when it does not move. */
export function listMove(count: number, index: number, key: string): number | null {
  let next: number | null = null;
  if (key === "ArrowDown") next = index + 1;
  else if (key === "ArrowUp") next = index - 1;
  else if (key === "Home") next = 0;
  else if (key === "End") next = count - 1;
  if (next === null || next < 0 || next >= count || next === index) return null;
  return next;
}

/** The status a task moves to when it is marked done (the first final one) or open again (the first open one). */
export function toggledStatus(task: Task, statuses: readonly Status[]): Status | null {
  const ordered = orderStatuses(statuses);
  const done = isDone(task, statuses);
  return ordered.find((status) => status.is_final !== done) ?? null;
}

/** The status next to `current` in board order (`step` -1 or 1), or null at the edge. */
export function adjacentStatus(statuses: readonly Status[], current: string, step: number): Status | null {
  const ordered = orderStatuses(statuses);
  const at = ordered.findIndex((status) => status.id === current);
  return ordered[(at < 0 ? 0 : at) + step] ?? null;
}

/** The task as it will look once `patch` is saved, so the screen can change before the server answers. */
export function applyPatch(task: Task, patch: TaskPatch, labels: readonly Label[]): Task {
  const next: Task = { ...task };
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.priority !== undefined) next.priority = patch.priority;
  if (patch.assignee_ids !== undefined) {
    next.assignee_ids = [...new Set(patch.assignee_ids)];
    next.assignee_id = next.assignee_ids[0] ?? null;
  } else if (patch.assignee_id !== undefined) {
    next.assignee_id = patch.assignee_id;
    next.assignee_ids = patch.assignee_id ? [patch.assignee_id] : [];
  }
  if (patch.due_date !== undefined) next.due_date = patch.due_date;
  if (patch.label_ids !== undefined) {
    const known = [...labels, ...task.labels];
    next.labels = patch.label_ids.flatMap((id) => known.find((label) => label.id === id) ?? []).filter(
      (label, index, all) => all.findIndex((other) => other.id === label.id) === index,
    );
  }
  return next;
}

/** `tasks` with `task` put in place of the one with its id, or added at the end. */
export function upsertTask(tasks: readonly Task[], task: Task): Task[] {
  const at = tasks.findIndex((other) => other.id === task.id);
  if (at < 0) return [...tasks, task];
  return tasks.map((other, index) => (index === at ? task : other));
}

export const removeTask = (tasks: readonly Task[], id: string): Task[] => tasks.filter((task) => task.id !== id);

const KEY = /^[A-Z][A-Z0-9]{1,9}$/;

/** Whether `key` can prefix task refs: 2 to 10 capitals or digits, starting with a letter. */
export const validKey = (key: string): boolean => KEY.test(key);

/** A project key from its name: the initials of several words, or the start of one word. */
export function suggestKey(name: string): string {
  const parts = name
    .normalize("NFD")
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const first = parts.find((part) => /^[A-Za-z]/.test(part));
  if (!first) return "";
  const raw = parts.length > 1 ? parts.map((part) => part[0]).join("") : first.slice(0, 4);
  const key = raw.toUpperCase().replace(/^[0-9]+/, "").slice(0, 10);
  return key.length >= 2 ? key : first.slice(0, 3).toUpperCase();
}

const LAST_PROJECT = "omz.tasks.lastProject";
const VIEW = "omz.tasks.view";

export type View = "board" | "list";

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice lasts until the page closes.
  }
}

/** The project quick add used last, so My tasks can offer it first. */
export const lastProject = (): string | null => stored(LAST_PROJECT);
export const rememberProject = (id: string) => store(LAST_PROJECT, id);
export const savedView = (): View => (stored(VIEW) === "list" ? "list" : "board");
export const saveView = (view: View) => store(VIEW, view);

/** Whether a key press happened while typing, where single-letter shortcuts must not fire. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target as HTMLInputElement).type;
  return !["checkbox", "radio", "button", "submit", "reset"].includes(type);
}

/** When something happened, as a short phrase: "just now", "5 min ago", "3 h ago", "yesterday", else the date. */
export function timeAgo(at: string, now: Date, locale?: string): string {
  if (Number.isNaN(new Date(at).getTime())) return "";
  return formatAgo(at, locale, now);
}

/** Colors offered for a new label; each reads on light and dark surfaces. */
export const LABEL_COLORS: readonly string[] = ["#3f6fb5", "#2f807d", "#9a7524", "#6e5fae", "#b83a32", "#7b766f"];

/** The color for the next new label: the first one no label uses yet, else round the palette. */
export function nextLabelColor(labels: readonly Label[]): string {
  const used = new Set(labels.map((label) => label.color.toLowerCase()));
  return LABEL_COLORS.find((color) => !used.has(color)) ?? LABEL_COLORS[labels.length % LABEL_COLORS.length] ?? "#7b766f";
}
