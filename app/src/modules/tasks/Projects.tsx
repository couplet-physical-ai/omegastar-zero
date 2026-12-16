import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { Link, useRouter } from "../../shell/router";
import { Button, Dialog, EmptyState, Field, Input, Textarea } from "../../ui";
import { tasksApi } from "./api";
import { useTasks } from "./data";
import { listMove, suggestKey, validKey } from "./state";
import type { Project } from "./types";

export const projectPath = (project: Pick<Project, "id">) => `/tasks/projects/${encodeURIComponent(project.id)}`;

function NewProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { workspace, addProject, announce } = useTasks();
  const { navigate } = useRouter();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [takenKey, setTakenKey] = useState<string | null>(null);
  const shownKey = keyTouched ? key : suggestKey(name);
  let keyError: string | null = null;
  if (shownKey && !validKey(shownKey)) keyError = "2 to 10 capital letters or digits, starting with a letter.";
  else if (shownKey && shownKey === takenKey) keyError = `Another project uses ${shownKey}. Pick another key.`;
  const close = () => {
    setName("");
    setKey("");
    setKeyTouched(false);
    setDescription("");
    setError(null);
    setTakenKey(null);
    onClose();
  };
  const submit = async () => {
    if (!name.trim() || keyError || !validKey(shownKey) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const project = await tasksApi.createProject({ workspace_id: workspace.id, name: name.trim(), key: shownKey, description: description.trim() });
      addProject(project);
      announce(`Created project ${project.name}`);
      close();
      navigate(projectPath(project));
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "project_key_taken") setTakenKey(shownKey);
      else setError(failure instanceof ApiError ? failure.message : "The project was not created.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title="New project"
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form="tasks-new-project" busy={busy} disabled={!name.trim() || Boolean(keyError) || !validKey(shownKey)}>
            Create project
          </Button>
        </>
      }
    >
      <form
        id="tasks-new-project"
        className="tasks-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label="Name">
          <Input value={name} autoFocus maxLength={120} onChange={(event) => setName(event.target.value)} placeholder="Site rollout" />
        </Field>
        <Field label="Key" hint="Starts every task number, as in KEY-12." error={keyError}>
          <Input
            mono
            value={shownKey}
            maxLength={10}
            onChange={(event) => {
              setKeyTouched(true);
              setKey(event.target.value.toUpperCase());
            }}
          />
        </Field>
        <Field label="Description (optional)">
          <Textarea value={description} rows={3} onChange={(event) => setDescription(event.target.value)} />
        </Field>
        {error ? (
          <p className="tasks-form__error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

/** Every project in the workspace. Arrow keys move between them. */
export function Projects() {
  const { projects } = useTasks();
  const [creating, setCreating] = useState(() => new URLSearchParams(window.location.search).get("new") === "1");
  const list = useRef<HTMLUListElement>(null);
  const open = projects.filter((project) => !project.archived).toSorted((a, b) => a.name.localeCompare(b.name));
  const archived = projects.filter((project) => project.archived).toSorted((a, b) => a.name.localeCompare(b.name));
  const all = [...open, ...archived];
  const returnTo = useRef<HTMLElement | null>(null);
  const startCreating = () => {
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCreating(true);
  };
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("new") === "1") window.history.replaceState(null, "", "/tasks/projects");
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>, index: number) => {
    const next = listMove(all.length, index, event.key);
    if (next === null) return;
    event.preventDefault();
    list.current?.querySelectorAll<HTMLAnchorElement>("a")[next]?.focus();
  };
  return (
    <div className="tasks-screen">
      <div className="tasks-screen__head">
        <h1 className="tasks-title">Projects</h1>
        <Button variant="primary" icon="plus" onClick={startCreating}>
          New project
        </Button>
      </div>
      {all.length === 0 ? (
        <EmptyState
          icon="grid"
          title="No projects yet"
          body="A project holds the tasks for one team or one piece of work."
          action={
            <Button variant="primary" icon="plus" onClick={startCreating}>
              New project
            </Button>
          }
        />
      ) : (
        <ul className="tasks-projects" ref={list} aria-label="Projects">
          {all.map((project, index) => (
            <li key={project.id}>
              <Link className="tasks-project" to={projectPath(project)} onKeyDown={(event) => onKeyDown(event, index)}>
                <span className="tasks-project__key">{project.key}</span>
                <span className="tasks-project__name">{project.name}</span>
                {project.description ? <span className="tasks-project__description">{project.description}</span> : null}
                {project.archived ? <span className="tasks-project__archived">Archived</span> : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <NewProjectDialog
        open={creating}
        onClose={() => {
          setCreating(false);
          if (returnTo.current?.isConnected) returnTo.current.focus();
        }}
      />
    </div>
  );
}
