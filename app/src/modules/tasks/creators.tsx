// "Add new …" for Tasks' lists: a project where tasks pick one, a label where they take labels. Creating either
// needs tasks:write or tasks:admin (`may_write` in `crates/omz-tasks/src/api.rs`).
import { useState } from "react";

import { ApiError } from "../../api/client";
import { type CreateFormProps, type Creator, FormDialog, FormField, formKey, Input, type SelectOption, TextAreaField, TextField, useForm } from "../../ui";
import { tasksApi } from "./api";
import { useTasks } from "./data";
import { labelName, projectKey, projectName, projectServerCodes } from "./rules";
import { nextLabelColor, suggestKey } from "./state";
import type { Label, Project } from "./types";

const MAY_WRITE = ["tasks:write", "tasks:admin"] as const;

const keyTaken = (key: string) => `Another project uses ${key}. Pick another key.`;

interface ProjectValues {
  name: string;
  key: string;
  description: string;
}

/** The New project dialog: on the Projects screen, and behind "Add new project…" in a project list. */
export function NewProjectForm({ initialText, onCreated, onClose, open = true }: CreateFormProps<Project> & { open?: boolean }) {
  const { workspace, addProject, announce } = useTasks();
  const [taken, setTaken] = useState<readonly string[]>([]);
  const form = useForm({
    formKey: formKey("tasks", "project", "new"),
    initial: { name: initialText, key: suggestKey(initialText), description: "" },
    rules: { name: projectName, key: { ...projectKey, check: (value) => (typeof value === "string" && taken.includes(value.trim().toUpperCase()) ? keyTaken(value.trim().toUpperCase()) : null) } },
    serverCodes: projectServerCodes,
    afterSuccess: "reset",
    onSubmit: async (values: ProjectValues) => {
      const key = values.key.trim().toUpperCase();
      try {
        return await tasksApi.createProject({ workspace_id: workspace.id, name: values.name.trim(), key, description: values.description.trim() });
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === "project_key_taken") {
          setTaken((keys) => [...keys, key]);
          throw new ApiError(failure.status, failure.code, keyTaken(key), failure.hint, failure.fields);
        }
        throw failure;
      }
    },
    onSuccess: (project) => {
      addProject(project);
      announce(`Created project ${project.name}`);
      onCreated(project);
    },
  });
  // The key follows the name until someone types a key of their own.
  const rename = (name: string) => form.patch(form.values.key === suggestKey(form.values.name) ? { name, key: suggestKey(name) } : { name });
  return (
    <FormDialog form={form} open={open} title="New project" submit="Create project" onClose={onClose}>
      <FormField name="name" label="Name">
        {(field) => (
          <Input
            id={field.id}
            name={field.name}
            value={String(field.value)}
            autoFocus
            maxLength={field.maxLength}
            placeholder="Site rollout"
            onChange={(event) => rename(event.target.value)}
            onBlur={field.onBlur}
            aria-invalid={field.error ? true : undefined}
            aria-describedby={field.describedBy}
            aria-required={field.required || undefined}
          />
        )}
      </FormField>
      <FormField name="key" label="Key" hint="Starts every task number, as in KEY-12.">
        {(field) => (
          <Input
            id={field.id}
            name={field.name}
            mono
            value={String(field.value)}
            maxLength={field.maxLength}
            autoComplete="off"
            onChange={(event) => field.onChange(event.target.value.toUpperCase())}
            onBlur={field.onBlur}
            aria-invalid={field.error ? true : undefined}
            aria-describedby={field.describedBy}
            aria-required={field.required || undefined}
          />
        )}
      </FormField>
      <TextAreaField name="description" label="Description (optional)" rows={3} />
    </FormDialog>
  );
}

function NewProjectOption({ initialText, onCreated, onClose }: CreateFormProps<SelectOption>) {
  return <NewProjectForm initialText={initialText} onClose={onClose} onCreated={(project) => onCreated({ value: project.id, label: project.name })} />;
}

const named = (list: readonly Label[], name: string) => list.find((label) => label.name.toLowerCase() === name.toLowerCase());

function NewLabel({ initialText, onCreated, onClose }: CreateFormProps<Label>) {
  const { labels, workspace, addLabel } = useTasks();
  const form = useForm({
    formKey: formKey("tasks", "label", "new"),
    initial: { name: initialText },
    rules: { name: labelName },
    serverCodes: { invalid_name: "name", label_exists: "name" },
    onSubmit: async (values: { name: string }): Promise<Label> => {
      const name = values.name.trim();
      const known = named(labels, name);
      if (known) return known;
      try {
        return await tasksApi.createLabel(workspace.id, name, nextLabelColor(labels));
      } catch (failure) {
        // Someone else made it a moment ago: take theirs.
        if (!(failure instanceof ApiError && failure.code === "label_exists")) throw failure;
        const existing = named(await tasksApi.labels(workspace.id).catch(() => []), name);
        if (existing) return existing;
        throw failure;
      }
    },
    onSuccess: (label) => {
      addLabel(label);
      onCreated(label);
    },
  });
  return (
    <FormDialog form={form} title="New label" submit="Create label" onClose={onClose}>
      <TextField name="name" label="Name" autoComplete="off" autoFocus />
    </FormDialog>
  );
}

export const projectCreator: Creator<SelectOption> = { noun: "project", permission: MAY_WRITE, Form: NewProjectOption };
export const labelCreator: Creator<Label> = { noun: "label", permission: MAY_WRITE, Form: NewLabel };
