/** Sample tasks data for the tests and the visual QA mock. Names are made up. */
import type { Comment, Label, Project, Status, Task } from "./types";

export const ME = "p-me";
export const RIA = "p-ria";
export const OTTO = "p-otto";

export const STATUSES: Status[] = [
  { id: "to-do", name: "To do", position: 0, is_final: false },
  { id: "in-progress", name: "In progress", position: 1, is_final: false },
  { id: "in-review", name: "In review", position: 2, is_final: false },
  { id: "done", name: "Done", position: 3, is_final: true },
];

export const LABELS: Label[] = [
  { id: "l-bug", name: "Bug", color: "#b83a32" },
  { id: "l-site", name: "Site", color: "#2f807d" },
  { id: "l-docs", name: "Docs", color: "#3f6fb5" },
];

export const PROJECTS: Project[] = [
  { id: "pr-ops", key: "OPS", name: "Site rollout", icon: "", description: "Getting the second site live.", archived: false, created_at: "2026-11-01T10:00:00Z" },
  { id: "pr-web", key: "WEB", name: "Website", icon: "", description: "", archived: false, created_at: "2026-11-02T10:00:00Z" },
  { id: "pr-old", key: "OLD", name: "Old launch", icon: "", description: "", archived: true, created_at: "2026-01-02T10:00:00Z" },
];

let next = 1;

/** A task as a 0.3.0 server sends it: `assignee_ids` follows `assignee_id` unless given. */
export function task(over: Partial<Task> & { title: string }): Task {
  const number = over.number ?? next++;
  const project = PROJECTS.find((one) => one.id === (over.project_id ?? "pr-ops")) ?? PROJECTS[0];
  const assignees = over.assignee_ids ?? (over.assignee_id ? [over.assignee_id] : []);
  return {
    id: `t-${project?.key ?? "X"}-${number}`,
    ref: `${project?.key ?? "X"}-${number}`,
    number,
    project_id: project?.id ?? "pr-ops",
    description: "",
    status: "to-do",
    priority: "no-priority",
    creator_id: ME,
    start_date: null,
    due_date: null,
    labels: [],
    links: [],
    position: number,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    ...over,
    assignee_id: assignees[0] ?? null,
    assignee_ids: assignees,
  };
}

/** `today` plus `days`, as `YYYY-MM-DD`. */
export function dayFrom(today: string, days: number): string {
  const [y = 0, m = 1, d = 1] = today.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/** A believable project board around `today`. */
export function sampleTasks(today: string): Task[] {
  next = 1;
  const [bug, site, docs] = LABELS;
  return [
    task({ title: "Order the inverter spares", status: "to-do", priority: "high", assignee_id: ME, due_date: dayFrom(today, -2), labels: site ? [site] : [] }),
    task({ title: "Confirm the crane booking for the tank lift", status: "to-do", priority: "urgent", assignee_id: ME, due_date: today }),
    task({ title: "Write the commissioning checklist", status: "in-progress", priority: "medium", assignee_id: ME, due_date: dayFrom(today, 3), labels: docs ? [docs] : [], description: "Start from the first site's list. Ask @[Ria Patel](person:p-ria) for the safety section." }),
    task({ title: "Fix the alarm that fires on every restart", status: "in-review", priority: "high", assignee_id: RIA, labels: bug ? [bug] : [] }),
    task({ title: "Plan the operator training day", status: "to-do", priority: "low", assignee_id: OTTO, due_date: dayFrom(today, 12) }),
    task({ title: "Survey the access road", status: "done", priority: "medium", assignee_id: ME, due_date: dayFrom(today, -5) }),
    task({ title: "Pick the spare parts shelf layout", status: "to-do", priority: "no-priority", assignee_id: null }),
    task({ title: "Refresh the home page photos", project_id: "pr-web", status: "in-progress", priority: "low", assignee_id: ME, due_date: dayFrom(today, 20) }),
    task({ title: "Draft the site tour page", project_id: "pr-web", status: "to-do", priority: "medium", assignee_id: ME }),
  ];
}

export const COMMENTS: Comment[] = [
  { id: "c-1", task_id: "t-OPS-3", author_id: RIA, body: "The safety section is in the shared folder.", created_at: "2026-12-15T09:00:00Z", updated_at: "2026-12-15T09:00:00Z" },
  { id: "c-2", task_id: "t-OPS-3", author_id: ME, body: "Thanks @[Ria Patel](person:p-ria), merging it in today.", created_at: "2026-12-16T08:10:00Z", updated_at: "2026-12-16T08:10:00Z" },
];

/** People as the directory (`GET /api/v1/people`) lists them. */
export const PEOPLE = [
  { id: ME, name: "Sam Rivera", email: "sam@example.org", title: "Site lead", active: true },
  { id: RIA, name: "Ria Patel", email: "ria@example.org", title: "Controls engineer", active: true },
  { id: OTTO, name: "Otto Lind", email: "otto@example.org", title: "Field technician", active: true },
];
