import { useId, useState } from "react";

import { ApiError } from "../../api/client";
import { Icon, IconButton, Kbd, Select, Spinner, useToast } from "../../ui";
import { tasksApi } from "./api";
import { useTasks } from "./data";
import { lastProject, rememberProject } from "./state";
import type { Status } from "./types";

export const QUICK_ADD = "data-tasks-quick-add";

/** Puts the caret in the screen's quick add field, as the `n` shortcut does. */
export function focusQuickAdd(): boolean {
  const field = document.querySelector<HTMLInputElement>(`[${QUICK_ADD}]`);
  if (!field) return false;
  field.focus();
  return true;
}

/**
 * One line to add a task: type a title, press Enter, and the field stays ready for the next one.
 * Without a fixed `project` it offers a project and assigns the task to the person adding it.
 */
export function QuickAdd({
  project,
  status,
  onClearStatus,
}: {
  project?: string;
  /** The column new tasks go into, when someone chose one with a column's add button. */
  status?: Status | null;
  onClearStatus?: () => void;
}) {
  const { me, projects, publish, announce } = useTasks();
  const toast = useToast();
  const id = useId();
  const open = projects.filter((one) => !one.archived);
  const [chosen, setChosen] = useState(() => {
    const last = lastProject();
    return open.some((one) => one.id === last) ? (last ?? "") : (open[0]?.id ?? "");
  });
  const target = project ?? (open.some((one) => one.id === chosen) ? chosen : (open[0]?.id ?? ""));
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const mine = project === undefined;

  const submit = async () => {
    const text = title.trim();
    if (!text || !target || busy) return;
    setBusy(true);
    try {
      const task = await tasksApi.create(target, {
        title: text,
        ...(status ? { status: status.id } : {}),
        ...(mine ? { assignee_id: me } : {}),
      });
      rememberProject(target);
      setTitle("");
      publish({ kind: "saved", task });
      announce(`Created ${task.ref}, ${task.title}`);
    } catch (error) {
      toast({ tone: "error", message: "The task was not created", hint: error instanceof ApiError ? error.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  if (!target) return null;
  return (
    <form
      className="tasks-quick"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <span className="tasks-quick__icon">{busy ? <Spinner size={14} label="Adding" /> : <Icon name="plus" size={15} />}</span>
      <input
        id={id}
        className="tasks-quick__input"
        {...{ [QUICK_ADD]: "" }}
        value={title}
        placeholder={status ? `Add a task to ${status.name}` : "Add a task"}
        aria-label={status ? `New task title, in ${status.name}` : "New task title"}
        aria-describedby={`${id}-hint`}
        autoComplete="off"
        maxLength={500}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && (title || status)) {
            event.preventDefault();
            event.stopPropagation();
            setTitle("");
            onClearStatus?.();
          } else if (event.key === "Escape") {
            event.currentTarget.blur();
          }
        }}
      />
      {status && onClearStatus ? (
        <span className="tasks-quick__status">
          {status.name}
          <IconButton icon="close" label={`Stop adding to ${status.name}`} size="sm" onClick={onClearStatus} />
        </span>
      ) : null}
      {mine ? (
        <Select
          className="tasks-quick__project"
          aria-label="Project for new tasks"
          value={target}
          options={open.map((one) => ({ value: one.id, label: one.name }))}
          onChange={(value) => {
            setChosen(value);
            rememberProject(value);
          }}
        />
      ) : null}
      <span className="tasks-quick__hint" id={`${id}-hint`}>
        {title ? (
          <>
            <Kbd>Enter</Kbd> to add
          </>
        ) : (
          <>
            <span className="ui-visually-hidden">Shortcut: </span>
            <Kbd>N</Kbd>
          </>
        )}
        {mine ? <span className="ui-visually-hidden">. New tasks are assigned to you.</span> : null}
      </span>
    </form>
  );
}
