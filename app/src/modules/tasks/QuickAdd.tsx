import { FieldError, formKey, FormStatus, Icon, IconButton, Kbd, Select, Spinner, useForm } from "../../ui";
import { tasksApi } from "./api";
import { projectCreator } from "./creators";
import { useTasks } from "./data";
import { bound } from "./parts";
import { taskTitle } from "./rules";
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

/** Adds the typed title, as Enter in the quick add field does; with nothing typed it only focuses the field. */
export function submitQuickAdd(): boolean {
  const field = document.querySelector<HTMLInputElement>(`[${QUICK_ADD}]`);
  if (!field) return false;
  field.focus();
  if (field.value.trim() !== "") field.form?.requestSubmit();
  return true;
}

interface QuickValues {
  title: string;
  project: string;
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
  const open = projects.filter((one) => !one.archived);
  const mine = project === undefined;
  const form = useForm({
    formKey: formKey("tasks", "quick-add", project ?? "mine"),
    initial: {
      title: "",
      project: (() => {
        const last = lastProject();
        return open.some((one) => one.id === last) ? (last ?? "") : (open[0]?.id ?? "");
      })(),
    },
    rules: { title: taskTitle },
    onSubmit: async (values: QuickValues) => {
      const task = await tasksApi.create(target, {
        title: values.title.trim(),
        ...(status ? { status: status.id } : {}),
        ...(mine ? { assignee_id: me } : {}),
      });
      rememberProject(target);
      return task;
    },
    onSuccess: (task, values) => {
      form.reset({ title: "", project: values.project });
      publish({ kind: "saved", task });
      announce(`Created ${task.ref}, ${task.title}`);
    },
  });
  const chosen = form.values.project;
  const target = project ?? (open.some((one) => one.id === chosen) ? chosen : (open[0]?.id ?? ""));
  const title = form.input("title", { hint: true });

  if (!target) return null;
  return (
    <form {...form.formProps} className="tasks-quick-form">
      <FormStatus form={form} summary="never" />
      <div className="tasks-quick">
        <span className="tasks-quick__icon">{form.submitting ? <Spinner size={14} label="Adding" /> : <Icon name="plus" size={15} />}</span>
        <input
          {...title}
          className="tasks-quick__input"
          {...{ [QUICK_ADD]: "" }}
          placeholder={status ? `Add a task to ${status.name}` : "Add a task"}
          aria-label={status ? `New task title, in ${status.name}` : "New task title"}
          autoComplete="off"
          onKeyDown={(event) => {
            if (event.key === "Escape" && (form.values.title || status)) {
              event.preventDefault();
              event.stopPropagation();
              form.set("title", "");
              form.setError("title", null);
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
            name="project"
            aria-label="Project for new tasks"
            value={target}
            options={open.map((one) => ({ value: one.id, label: one.name }))}
            create={projectCreator}
            onChange={(value) => {
              form.set("project", value);
              rememberProject(value);
            }}
          />
        ) : null}
        <span className="tasks-quick__hint" id={`${title.id}-hint`}>
          {form.values.title ? (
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
      </div>
      <FieldError field={bound(form.field("title", { hint: true }))} />
    </form>
  );
}
