import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { cx, IconButton, type PersonRef } from "../../ui";
import { Assignee, DueDate, LabelChips, PriorityIcon, StatusIcon } from "./parts";
import { adjacentStatus, type BoardColumn, gridMove } from "./state";
import type { Status, Task } from "./types";

const DRAG_TYPE = "application/x-omz-task";

/**
 * The board: one column per status. The whole board is one Tab stop.
 * Arrow keys move between cards. Alt with Left or Right moves the card to the next column.
 * Enter opens a card and `x` marks it done. Cards can also be dragged between columns.
 */
export function Board({
  columns,
  statuses,
  people,
  today,
  onOpen,
  onMove,
  onToggleDone,
  onAddTo,
}: {
  columns: readonly BoardColumn[];
  statuses: readonly Status[];
  people: ReadonlyMap<string, PersonRef>;
  today: string;
  onOpen: (task: Task) => void;
  onMove: (task: Task, status: Status) => void;
  onToggleDone: (task: Task) => void;
  onAddTo: (status: Status) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const follow = useRef<string | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const all = columns.flatMap((column) => column.tasks);
  const active = all.some((task) => task.id === activeId) ? activeId : (all[0]?.id ?? null);

  const cardOf = (id: string) => root.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`);
  useEffect(() => {
    const id = follow.current;
    if (!id) return;
    follow.current = null;
    root.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`)?.focus();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, task: Task, col: number, row: number) => {
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const next = adjacentStatus(statuses, columns[col]?.status.id ?? task.status, event.key === "ArrowRight" ? 1 : -1);
      if (next) {
        onMove(task, next);
        setActiveId(task.id);
        follow.current = task.id;
      }
      return;
    }
    if (event.key === "x" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      onToggleDone(task);
      follow.current = task.id;
      return;
    }
    const next = gridMove(
      columns.map((column) => column.tasks.length),
      { col, row },
      event.key,
    );
    if (!next) return;
    event.preventDefault();
    const target = columns[next.col]?.tasks[next.row];
    if (!target) return;
    setActiveId(target.id);
    cardOf(target.id)?.focus();
  };

  const onDrop = (event: DragEvent<HTMLElement>, status: Status) => {
    event.preventDefault();
    setDropOn(null);
    const id = event.dataTransfer.getData(DRAG_TYPE);
    const task = all.find((one) => one.id === id);
    if (task && task.status !== status.id) onMove(task, status);
  };

  return (
    <div className="tasks-board" ref={root} aria-describedby="tasks-board-keys">
      {columns.map((column, col) => {
        const headingId = `tasks-col-${column.status.id}`;
        return (
          <section
            key={column.status.id}
            className={cx("tasks-column", dropOn === column.status.id && "tasks-column--drop")}
            aria-labelledby={headingId}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setDropOn(column.status.id);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropOn(null);
            }}
            onDrop={(event) => onDrop(event, column.status)}
          >
            <div className="tasks-column__head">
              <StatusIcon status={column.status.id} statuses={statuses} />
              <h2 className="tasks-column__title" id={headingId}>
                {column.status.name}
              </h2>
              <span className="tasks-column__count" aria-label={`${column.tasks.length} tasks`}>
                {column.tasks.length}
              </span>
              <IconButton icon="plus" size="sm" label={`Add a task to ${column.status.name}`} onClick={() => onAddTo(column.status)} />
            </div>
            {column.tasks.length ? (
              <ul className="tasks-column__list" aria-labelledby={headingId}>
                {column.tasks.map((task, row) => (
                  <li key={task.id}>
                    <button
                      type="button"
                      className={cx("tasks-card", column.status.is_final && "tasks-card--done")}
                      data-task-id={task.id}
                      data-task-ref={task.ref}
                      tabIndex={task.id === active ? 0 : -1}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData(DRAG_TYPE, task.id);
                        event.dataTransfer.effectAllowed = "move";
                      }}
                      onFocus={() => setActiveId(task.id)}
                      onClick={() => onOpen(task)}
                      onKeyDown={(event) => onKeyDown(event, task, col, row)}
                    >
                      <span className="tasks-card__top">
                        <span className="tasks-ref">{task.ref}</span>
                        <Assignee id={task.assignee_id} people={people} />
                      </span>
                      <span className="tasks-card__title">{task.title}</span>
                      {task.priority !== "no-priority" || task.due_date || task.labels.length ? (
                        <span className="tasks-card__meta">
                          {task.priority !== "no-priority" ? <PriorityIcon priority={task.priority} /> : null}
                          {task.priority === "urgent" ? <span className="tasks-card__urgent">Urgent</span> : null}
                          {task.due_date ? <DueDate due={task.due_date} today={today} done={column.status.is_final} /> : null}
                          <LabelChips labels={task.labels} />
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="tasks-column__empty">No tasks</p>
            )}
          </section>
        );
      })}
    </div>
  );
}
