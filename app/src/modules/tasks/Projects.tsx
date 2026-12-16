import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { Button, EmptyState } from "../../ui";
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
