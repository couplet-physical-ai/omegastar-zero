import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { Button, EmptyState, FormDialog, holds, IconButton, PageHeader, useForm } from "../../ui";
import { tasksApi } from "./api";
import { NewProjectForm } from "./creators";
import { useTasks } from "./data";
import { listMove } from "./state";
import type { Project } from "./types";

export const projectPath = (project: Pick<Project, "id">) => `/tasks/projects/${encodeURIComponent(project.id)}`;

function NewProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { navigate } = useRouter();
  return (
    <NewProjectForm
      open={open}
      initialText=""
      onClose={onClose}
      onCreated={(project) => {
        onClose();
        navigate(projectPath(project));
      }}
    />
  );
}

/** Who may delete a project: the server checks `tasks:admin` (`projectDelete` in `server/src/modules/tasks/api.ts`). */
export function useMayDeleteProjects(): boolean {
  const { me } = useSession();
  return holds(me.permissions, me.roles, "tasks:admin");
}

/** Deleting a project asks for its key, typed: every task in it goes too. */
export function DeleteProjectDialog({ project, onClose, onDeleted }: { project: Project; onClose: () => void; onDeleted: () => void }) {
  const { removeProject, announce } = useTasks();
  // No draft: the dialog keeps the typed key itself and never stores it.
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => tasksApi.removeProject(project.id),
    onSuccess: () => {
      removeProject(project.id);
      announce(`Deleted ${project.name}`);
      onDeleted();
    },
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Delete ${project.name}?`}
      description="The project and every task in it, with their comments, are deleted for everyone. This cannot be undone."
      submit="Delete project"
      confirm={{ text: project.key }}
      onClose={onClose}
    />
  );
}

/** Every project in the workspace. Arrow keys move between them. */
export function Projects({ nav }: { nav?: ReactNode } = {}) {
  const { projects } = useTasks();
  const [creating, setCreating] = useState(() => new URLSearchParams(window.location.search).get("new") === "1");
  const [deleting, setDeleting] = useState<Project | null>(null);
  const mayDelete = useMayDeleteProjects();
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
      <PageHeader
        title="Projects"
        actions={
          <Button variant="primary" icon="plus" onClick={startCreating}>
            New project
          </Button>
        }
      />
      {nav}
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
              {mayDelete ? <IconButton className="tasks-project__delete" icon="trash" size="sm" label={`Delete ${project.name}`} onClick={() => setDeleting(project)} /> : null}
            </li>
          ))}
        </ul>
      )}
      {deleting ? <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} /> : null}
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
