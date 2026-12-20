import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { Avatar, cx, type FieldBinding, type PersonRef } from "../../ui";
import { assigneesOf, dueState, dueText, isoDay, listMove, priorityInfo } from "./state";
import type { Label, Priority, Status, Task } from "./types";

/**
 * A typed field as the shared `FieldError` takes it. Its props are typed `FieldBinding<unknown>`,
 * which a `FieldBinding<string>` does not fit because of its `onChange`. `FieldError` reads only the id and the error.
 */
export const bound = <T,>(field: FieldBinding<T>): FieldBinding => field as unknown as FieldBinding;

/** Today as `YYYY-MM-DD`, fixed for the life of the screen. */
export function useToday(): string {
  const [today] = useState(() => isoDay(new Date()));
  return today;
}

/** Three bars that fill with the priority; urgent is a filled square with a mark. */
export function PriorityIcon({ priority }: { priority: Priority }) {
  const info = priorityInfo(priority);
  if (priority === "urgent") {
    return (
      <svg className="tasks-priority tasks-priority--urgent" width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={`Priority: ${info.label}`}>
        <rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" />
        <path d="M7 3.8v4M7 10.2v.01" stroke="var(--surface)" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="tasks-priority" width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={`Priority: ${info.label}`}>
      {[0, 1, 2].map((bar) => (
        <rect key={bar} x={1.5 + bar * 4.2} y={9 - bar * 3} width="2.6" height={4 + bar * 3} rx="1" fill="currentColor" opacity={bar < info.rank ? 1 : 0.28} />
      ))}
    </svg>
  );
}

/** A status as a ring that fills toward done: empty, partly filled by position, a check when final. */
export function StatusIcon({ status, statuses }: { status: string; statuses: readonly Status[] }) {
  const known = statuses.find((other) => other.id === status);
  const open = statuses.filter((other) => !other.is_final);
  const step = known && !known.is_final ? open.findIndex((other) => other.id === known.id) : -1;
  const share = known?.is_final ? 1 : open.length > 1 && step > 0 ? step / open.length : 0;
  const label = known?.name ?? status;
  if (known?.is_final) {
    return (
      <svg className="tasks-status tasks-status--done" width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={`Status: ${label}`}>
        <circle cx="7" cy="7" r="6.25" fill="currentColor" />
        <path d="M4.3 7.2 6.2 9l3.5-3.9" stroke="var(--surface)" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  const angle = share * 2 * Math.PI;
  const x = 7 + 4 * Math.sin(angle);
  const y = 7 - 4 * Math.cos(angle);
  return (
    <svg className={cx("tasks-status", share > 0 && "tasks-status--active")} width="14" height="14" viewBox="0 0 14 14" role="img" aria-label={`Status: ${label}`}>
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      {share > 0 ? <path d={`M7 7V3A4 4 0 ${share > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`} fill="currentColor" /> : null}
    </svg>
  );
}

export function DueDate({ due, today, done = false }: { due: string; today: string; done?: boolean }) {
  const state = done ? null : dueState(due, today);
  return (
    <span className={cx("tasks-due", state && `tasks-due--${state}`)}>
      <span className="ui-visually-hidden">{state === "overdue" ? "Overdue, due " : "Due "}</span>
      {dueText(due, today)}
    </span>
  );
}

export function LabelChips({ labels }: { labels: readonly Label[] }) {
  if (!labels.length) return null;
  return (
    <span className="tasks-labels">
      <span className="ui-visually-hidden">Labels: </span>
      {labels.map((label) => (
        <span key={label.id} className="tasks-label">
          <span className="tasks-label__dot" style={{ background: label.color || "var(--neutral)" }} aria-hidden="true" />
          {label.name}
        </span>
      ))}
    </span>
  );
}

/** Faces shown before the rest are counted as "+N". */
export const FACES = 3;

/** "Ada", "Ada and Bo", "Ada, Bo and Cy". */
export function namesText(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Everyone a task is assigned to, as up to three faces and "+N" for the rest. */
export function Assignees({ task, people, size = 20 }: { task: Pick<Task, "assignee_id" | "assignee_ids">; people: ReadonlyMap<string, PersonRef>; size?: number }) {
  const ids = assigneesOf(task);
  if (!ids.length) return null;
  const names = ids.map((id) => people.get(id)?.name ?? "Someone");
  const shown = ids.slice(0, ids.length > FACES ? FACES - 1 : FACES);
  const more = ids.length - shown.length;
  const known = ids.every((id) => people.has(id));
  return (
    <span className="tasks-assignees" title={known ? `Assigned to ${namesText(names)}` : undefined}>
      <span className="ui-visually-hidden">Assigned to {namesText(names)}</span>
      {shown.map((id) => {
        const person = people.get(id);
        return (
          <span key={id} className="tasks-assignees__face" aria-hidden="true">
            <Avatar name={person?.name ?? "Assignee"} src={person?.photo_url ?? null} size={size} />
          </span>
        );
      })}
      {more ? (
        <span className="tasks-assignees__more" aria-hidden="true">
          +{more}
        </span>
      ) : null}
    </span>
  );
}

export interface TaskRowProps {
  task: Task;
  statuses: readonly Status[];
  people: ReadonlyMap<string, PersonRef>;
  today: string;
  projectName?: string;
  done: boolean;
  /** Off on My tasks, where every task is the person's own, unless they share it. */
  showAssignee?: boolean;
  onToggleDone: (task: Task) => void;
}

/**
 * Rows of tasks, grouped, as one keyboard stop: Tab lands on the current row, arrows and Home/End move,
 * Enter opens the task and `x` marks it done or open again.
 */
export function TaskRows({
  groups,
  label,
  render,
  onOpen,
  onToggleDone,
}: {
  groups: readonly { id: string; label: ReactNode; tasks: readonly Task[] }[];
  label: string;
  render: (task: Task) => Omit<TaskRowProps, "onToggleDone" | "task">;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task) => void;
}) {
  const flat = groups.flatMap((group) => group.tasks);
  const [activeId, setActiveId] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const active = flat.some((task) => task.id === activeId) ? activeId : (flat[0]?.id ?? null);
  const focusAt = (index: number) => {
    const task = flat[index];
    if (!task) return;
    setActiveId(task.id);
    root.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(task.id)}"]`)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, task: Task) => {
    const index = flat.findIndex((other) => other.id === task.id);
    if (event.key === "x" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      onToggleDone(task);
      return;
    }
    const next = listMove(flat.length, index, event.key);
    if (next !== null) {
      event.preventDefault();
      focusAt(next);
    }
  };
  return (
    <div className="tasks-rows" ref={root}>
      {groups.map((group) => {
        const headingId = `tasks-group-${label}-${group.id}`.replace(/\s+/g, "-");
        return (
          <section key={group.id} className="tasks-group" aria-labelledby={headingId}>
            <h2 className="tasks-group__head" id={headingId}>
              <span>{group.label}</span>
              <span className="tasks-group__count" aria-label={`${group.tasks.length} tasks`}>
                {group.tasks.length}
              </span>
            </h2>
            <ul className="tasks-group__list" aria-labelledby={headingId}>
              {group.tasks.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  {...render(task)}
                  tabStop={task.id === active}
                  onFocus={() => setActiveId(task.id)}
                  onOpen={() => onOpen(task)}
                  onKeyDown={(event) => onKeyDown(event, task)}
                  onToggleDone={onToggleDone}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function TaskRow({
  task,
  statuses,
  people,
  today,
  projectName,
  done,
  showAssignee = true,
  tabStop,
  onFocus,
  onOpen,
  onKeyDown,
  onToggleDone,
}: TaskRowProps & {
  tabStop: boolean;
  onFocus: () => void;
  onOpen: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <li className={cx("tasks-row", done && "tasks-row--done")}>
      <button
        type="button"
        className="tasks-row__check"
        tabIndex={-1}
        aria-label={done ? `Mark ${task.ref} open` : `Mark ${task.ref} done`}
        aria-pressed={done}
        title={done ? "Mark open (x)" : "Mark done (x)"}
        onClick={() => onToggleDone(task)}
      >
        <StatusIcon status={task.status} statuses={statuses} />
      </button>
      <button
        type="button"
        className="tasks-row__main"
        data-task-id={task.id}
        data-task-ref={task.ref}
        tabIndex={tabStop ? 0 : -1}
        onFocus={onFocus}
        onClick={onOpen}
        onKeyDown={onKeyDown}
      >
        <span className="tasks-ref">{task.ref}</span>
        <span className="tasks-row__title">{task.title}</span>
        <span className="ui-visually-hidden">{statuses.find((status) => status.id === task.status)?.name ?? task.status}</span>
        <span className="tasks-row__meta">
          {projectName ? <span className="tasks-row__project">{projectName}</span> : null}
          <LabelChips labels={task.labels} />
          {task.priority !== "no-priority" ? <PriorityIcon priority={task.priority} /> : null}
          {task.due_date ? <DueDate due={task.due_date} today={today} done={done} /> : null}
          {showAssignee ? <Assignees task={task} people={people} /> : null}
        </span>
      </button>
    </li>
  );
}
