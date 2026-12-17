// The workspace's labels, to rename, recolour or delete. A label belongs to every project, so deleting one takes it
// off every task that carries it. Writing needs tasks:write or tasks:admin, as creating one does.
import { useState } from "react";
import { createPortal } from "react-dom";

import { Button, Dialog, fieldAria, FieldGroup, FormDialog, formKey, TextField, useForm } from "../../ui";
import { tasksApi } from "./api";
import { useTasks } from "./data";
import { labelColor, labelName } from "./rules";
import { LABEL_COLORS } from "./state";
import type { Label } from "./types";

/** "on 3 tasks", or nothing when the server did not count. */
export function taskCount(label: Pick<Label, "task_count">): string | null {
  if (label.task_count === undefined) return null;
  if (label.task_count === 0) return "on no tasks";
  return label.task_count === 1 ? "on 1 task" : `on ${label.task_count} tasks`;
}

interface LabelValues {
  name: string;
  color: string;
}

function EditLabel({ label, onClose }: { label: Label; onClose: () => void }) {
  const { workspace, addLabel, publish, announce } = useTasks();
  const form = useForm({
    formKey: formKey("tasks", "label", label.id),
    initial: { name: label.name, color: label.color.toLowerCase() } as LabelValues,
    rules: { name: labelName, color: labelColor },
    serverCodes: { label_exists: "name" },
    onSubmit: (values: LabelValues) => tasksApi.updateLabel(workspace.id, label.id, { name: values.name.trim(), color: values.color }),
    onSuccess: (saved) => {
      addLabel({ ...saved, task_count: saved.task_count ?? label.task_count });
      publish({ kind: "reload" });
      announce(`Saved label ${saved.name}`);
      onClose();
    },
  });
  const colors = LABEL_COLORS.includes(label.color.toLowerCase()) ? LABEL_COLORS : [label.color.toLowerCase(), ...LABEL_COLORS];
  return (
    <FormDialog form={form} title={`Edit label ${label.name}`} submit="Save label" onClose={onClose}>
      <TextField name="name" label="Name" autoComplete="off" autoFocus />
      <FieldGroup name="color" label="Colour" className="tasks-color-group">
        {(field) => (
          <div className="tasks-color-choices">
            {colors.map((color, index) => (
              <label key={color} className="tasks-color-choice">
                <input
                  type="radio"
                  name={field.name}
                  value={color}
                  checked={field.value === color}
                  onChange={() => field.onChange(color)}
                  {...(index === 0 ? { id: field.id, ...fieldAria(field) } : {})}
                />
                <span className="tasks-label__dot" style={{ background: color }} aria-hidden="true" />
                <span className="ui-visually-hidden">{color}</span>
              </label>
            ))}
          </div>
        )}
      </FieldGroup>
    </FormDialog>
  );
}

function DeleteLabel({ label, onClose }: { label: Label; onClose: () => void }) {
  const { workspace, removeLabel, publish, announce } = useTasks();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => tasksApi.removeLabel(workspace.id, label.id),
    onSuccess: () => {
      removeLabel(label.id);
      publish({ kind: "reload" });
      announce(`Deleted label ${label.name}`);
      onClose();
    },
  });
  const said =
    label.task_count === undefined
      ? "It comes off every task that carries it. The tasks stay."
      : label.task_count === 0
        ? "No task carries it."
        : `It is ${taskCount(label)}. It comes off them, and the tasks stay.`;
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete label ${label.name}?`}
      description={said}
      submit="Delete label"
      onClose={onClose}
    />
  );
}

/** The Labels dialog: every label with Edit and Delete. */
export function LabelManager({ onClose }: { onClose: () => void }) {
  const { labels } = useTasks();
  const [editing, setEditing] = useState<Label | null>(null);
  const [deleting, setDeleting] = useState<Label | null>(null);
  const sorted = labels.toSorted((a, b) => a.name.localeCompare(b.name));
  const back = () => {
    setEditing(null);
    setDeleting(null);
  };
  return createPortal(
    <>
      <Dialog open={!editing && !deleting} title="Labels" onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
        {sorted.length ? (
          <ul className="tasks-label-list" aria-label="Labels">
            {sorted.map((label) => (
              <li key={label.id} className="tasks-label-row">
                <span className="tasks-label__dot" style={{ background: label.color || "var(--neutral)" }} aria-hidden="true" />
                <span className="tasks-label-row__name">{label.name}</span>
                <span className="tasks-label-row__count">{taskCount(label)}</span>
                <Button size="sm" variant="ghost" aria-label={`Edit label ${label.name}`} onClick={() => setEditing(label)}>
                  Edit
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Delete label ${label.name}`} onClick={() => setDeleting(label)}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="tasks-note">No labels yet. Make one from a task's Labels.</p>
        )}
      </Dialog>
      {editing ? <EditLabel label={editing} onClose={back} /> : null}
      {deleting ? <DeleteLabel label={deleting} onClose={back} /> : null}
    </>,
    document.body,
  );
}
