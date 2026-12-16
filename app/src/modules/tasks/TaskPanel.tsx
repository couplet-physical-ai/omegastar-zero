import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";

import { ApiError } from "../../api/client";
import { useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Avatar, Button, Chip, Dialog, EmptyState, IconButton, Input, MentionInput, MentionText, PeoplePicker, Select, Spinner, useToast } from "../../ui";
import { useSaveTask } from "./actions";
import { isNotSetUp, tasksApi } from "./api";
import { usePeople, useTaskChanges, useTasks } from "./data";
import { projectPath } from "./Projects";
import { nextLabelColor, orderStatuses, PRIORITIES, timeAgo } from "./state";
import type { Comment, Label, Priority, Status, Task, TaskPatch } from "./types";

const isSubmitKey = (event: KeyboardEvent) => event.key === "Enter" && (event.metaKey || event.ctrlKey);

/** A labelled row of the properties list. */
function Property({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="tasks-prop">
      <label className="tasks-prop__label" htmlFor={id}>
        {label}
      </label>
      <div className="tasks-prop__value">{children(id)}</div>
    </div>
  );
}

function TitleField({ task, onSave, onEscape }: { task: Task; onSave: (title: string) => void; onEscape: () => void }) {
  const [title, setTitle] = useState(task.title);
  const [was, setWas] = useState(task.title);
  if (task.title !== was) {
    setWas(task.title);
    setTitle(task.title);
  }
  const commit = () => {
    const text = title.trim();
    if (!text) setTitle(task.title);
    else if (text !== task.title) onSave(text);
  };
  return (
    <textarea
      className="tasks-panel__title"
      aria-label="Title"
      rows={1}
      value={title}
      maxLength={500}
      onChange={(event) => setTitle(event.target.value.replace(/\n/g, " "))}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === "Escape" && title !== task.title) {
          event.preventDefault();
          event.stopPropagation();
          onEscape();
          setTitle(task.title);
        }
      }}
    />
  );
}

function Description({ task, onSave, onEscape }: { task: Task; onSave: (text: string) => Promise<unknown>; onEscape: () => void }) {
  const { navigate } = useRouter();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.description);
  const [busy, setBusy] = useState(false);
  const editButton = useRef<HTMLSpanElement>(null);
  const stop = () => {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.querySelector("button")?.focus());
  };
  const save = async () => {
    setBusy(true);
    await onSave(draft);
    setBusy(false);
    stop();
  };
  if (editing) {
    return (
      <div className="tasks-desc tasks-desc--editing">
        <MentionInput
          className="tasks-desc__input"
          aria-label="Description"
          value={draft}
          rows={6}
          autoFocus
          placeholder="Add details. Type @ to mention someone."
          onChange={setDraft}
          onKeyDown={(event) => {
            if (isSubmitKey(event)) {
              event.preventDefault();
              void save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onEscape();
              stop();
            }
          }}
        />
        <div className="tasks-desc__actions">
          <span className="tasks-hint">Ctrl + Enter saves, Esc cancels</span>
          <Button size="sm" onClick={stop}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="tasks-desc">
      {task.description.trim() ? (
        <div className="tasks-desc__text">
          <MentionText text={task.description} onOpen={navigate} />
        </div>
      ) : null}
      <span ref={editButton}>
        <Button
          size="sm"
          variant="ghost"
          icon={task.description.trim() ? undefined : "plus"}
          onClick={() => {
            setDraft(task.description);
            setEditing(true);
          }}
        >
          {task.description.trim() ? "Edit description" : "Add description"}
        </Button>
      </span>
    </div>
  );
}

function Labels({ task, onSave }: { task: Task; onSave: (ids: string[]) => void }) {
  const { labels, workspace, addLabel } = useTasks();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const chosen = new Set(task.labels.map((label) => label.id));
  const all = [...labels, ...task.labels.filter((label) => !labels.some((known) => known.id === label.id))];
  const toggle = (id: string) => onSave(chosen.has(id) ? [...chosen].filter((other) => other !== id) : [...chosen, id]);
  const pick = (label: Label) => {
    addLabel(label);
    onSave([...chosen, label.id]);
    setName("");
    setAdding(false);
  };
  const create = async () => {
    const text = name.trim();
    if (!text) return;
    const named = (list: readonly Label[]) => list.find((label) => label.name.toLowerCase() === text.toLowerCase());
    const known = named(labels);
    if (known) return pick(known);
    try {
      pick(await tasksApi.createLabel(workspace.id, text, nextLabelColor(labels)));
    } catch (error) {
      const taken = error instanceof ApiError && error.code === "label_exists";
      const existing = taken ? named(await tasksApi.labels(workspace.id).catch(() => [])) : undefined;
      if (existing) return pick(existing);
      toast({
        tone: "error",
        message: taken ? `There is already a label “${text}”` : "The label was not created",
        hint: error instanceof ApiError && !taken ? error.message : undefined,
      });
    }
  };
  return (
    <div className="tasks-label-picker" role="group" aria-label="Labels">
      {all.map((label) => (
        <Chip key={label.id} pressed={chosen.has(label.id)} onClick={() => toggle(label.id)}>
          <span className="tasks-label__dot" style={{ background: label.color || "var(--neutral)" }} aria-hidden="true" />
          {label.name}
        </Chip>
      ))}
      {adding ? (
        <form
          className="tasks-label-picker__new"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Input
            aria-label="New label name"
            value={name}
            autoFocus
            maxLength={40}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setAdding(false);
              }
            }}
          />
          <Button size="sm" type="submit">
            Add
          </Button>
        </form>
      ) : (
        <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(true)}>
          New label
        </Button>
      )}
    </div>
  );
}

function Comments({ task }: { task: Task }) {
  const { me } = useTasks();
  const { navigate } = useRouter();
  const toast = useToast();
  const loaded = useLoad(() => tasksApi.comments(task.ref), task.ref);
  const [comments, setComments] = useState<Comment[] | null>(null);
  const [source, setSource] = useState(loaded.data);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [now] = useState(() => new Date());
  if (loaded.data !== source) {
    setSource(loaded.data);
    if (loaded.data) setComments(loaded.data);
  }
  useTaskChanges((change) => {
    if (change.kind === "reload" || (change.kind === "comments" && change.taskId === task.id)) loaded.reload();
  });
  const list = comments ?? [];
  const people = usePeople(list.flatMap((comment) => (comment.author_id ? [comment.author_id] : [])));
  const send = async () => {
    if (!draft.trim() || busy) return;
    setBusy(true);
    try {
      const comment = await tasksApi.comment(task.ref, draft.trim());
      setComments((all) => [...(all ?? []), comment]);
      setDraft("");
    } catch (error) {
      toast({ tone: "error", message: "The comment was not posted", hint: error instanceof ApiError ? error.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  const remove = async (comment: Comment) => {
    try {
      await tasksApi.removeComment(comment.id);
      setComments((all) => (all ?? []).filter((other) => other.id !== comment.id));
    } catch (error) {
      toast({ tone: "error", message: "The comment was not deleted", hint: error instanceof ApiError ? error.message : undefined });
    }
  };
  return (
    <section className="tasks-comments" aria-labelledby="tasks-comments-title">
      <h3 className="tasks-section-title" id="tasks-comments-title">
        Comments {comments ? <span className="tasks-group__count">{list.length}</span> : null}
      </h3>
      {loaded.error && !comments ? <p className="tasks-note">Comments did not load. {loaded.error.message}</p> : null}
      {!comments && !loaded.error ? <Spinner label="Loading comments" /> : null}
      {list.length ? (
        <ol className="tasks-comments__list">
          {list.map((comment) => {
            const author = comment.author_id ? people.get(comment.author_id) : undefined;
            const name = author?.name ?? (comment.author_id ? "Someone" : "Tasks");
            return (
              <li key={comment.id} className="tasks-comment">
                <Avatar name={name} src={author?.photo_url ?? null} size={24} />
                <div className="tasks-comment__main">
                  <div className="tasks-comment__head">
                    <span className="tasks-comment__author">{name}</span>
                    <time dateTime={comment.created_at} className="tasks-comment__time">
                      {timeAgo(comment.created_at, now)}
                    </time>
                    {comment.author_id === me ? (
                      <IconButton icon="trash" size="sm" label="Delete comment" onClick={() => void remove(comment)} />
                    ) : null}
                  </div>
                  <div className="tasks-comment__body">
                    <MentionText text={comment.body} onOpen={navigate} />
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
      <div className="tasks-composer">
        <MentionInput
          aria-label="New comment"
          value={draft}
          rows={2}
          placeholder="Write a comment. Type @ to mention someone."
          onChange={setDraft}
          onKeyDown={(event) => {
            if (isSubmitKey(event)) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className="tasks-composer__actions">
          <span className="tasks-hint">Ctrl + Enter sends</span>
          <Button size="sm" variant="primary" busy={busy} disabled={!draft.trim()} onClick={() => void send()}>
            Comment
          </Button>
        </div>
      </div>
    </section>
  );
}

function Details({ task: initial, onClose, swallowEscape }: { task: Task; onClose: () => void; swallowEscape: () => void }) {
  const { me, project, statuses: statusesOf, publish, announce } = useTasks();
  const { navigate } = useRouter();
  const toast = useToast();
  const save = useSaveTask();
  const [task, setTask] = useState(initial);
  const [statuses, setStatuses] = useState<Status[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useTaskChanges((change) => {
    if (change.kind === "reload") {
      void tasksApi.task(task.id).then(setTask, () => undefined);
      return;
    }
    if (change.kind === "comments" || change.task.id !== task.id) return;
    if (change.kind === "deleted") onClose();
    else setTask(change.task);
  });
  useEffect(() => {
    let live = true;
    void statusesOf(task.project_id).then((list) => live && setStatuses(orderStatuses(list)), () => undefined);
    return () => {
      live = false;
    };
  }, [statusesOf, task.project_id]);
  const owner = project(task.project_id);
  const patch = (change: TaskPatch, message?: string) => save(task, change, message);
  const remove = async () => {
    setDeleting(true);
    try {
      await tasksApi.remove(task.ref);
      setConfirming(false);
      publish({ kind: "deleted", task });
      announce(`Deleted ${task.ref}`);
    } catch (error) {
      toast({ tone: "error", message: `${task.ref} was not deleted`, hint: error instanceof ApiError ? error.message : undefined });
    } finally {
      setDeleting(false);
    }
  };
  const statusOptions = statuses.some((status) => status.id === task.status)
    ? statuses
    : [...statuses, { id: task.status, name: task.status, position: 0, is_final: false }];
  return (
    <>
      <div className="tasks-panel__head">
        <span className="tasks-ref">{task.ref}</span>
        {owner ? (
          <button
            type="button"
            className="tasks-panel__project"
            onClick={() => {
              onClose();
              navigate(projectPath(owner));
            }}
          >
            {owner.name}
          </button>
        ) : null}
        <span className="tasks-panel__spacer" />
        <IconButton icon="trash" label={`Delete ${task.ref}`} onClick={() => setConfirming(true)} />
        <IconButton icon="close" label="Close (Esc)" onClick={onClose} />
      </div>
      <div className="tasks-panel__body">
        <h2 className="ui-visually-hidden">{task.title}</h2>
        <TitleField task={task} onEscape={swallowEscape} onSave={(title) => void patch({ title })} />
        <div className="tasks-props">
          <Property label="Status">
            {(id) => (
              <Select
                id={id}
                value={task.status}
                options={statusOptions.map((status) => ({ value: status.id, label: status.name }))}
                onChange={(status) => void patch({ status }, `${task.ref} moved to ${statusOptions.find((one) => one.id === status)?.name ?? status}`)}
              />
            )}
          </Property>
          <Property label="Priority">
            {(id) => (
              <Select
                id={id}
                value={task.priority}
                options={PRIORITIES.map((priority) => ({ value: priority.id, label: priority.label }))}
                onChange={(priority) => void patch({ priority: priority as Priority })}
              />
            )}
          </Property>
          <Property label="Assignee">
            {(id) => (
              <div className="tasks-assign">
                <PeoplePicker
                  id={id}
                  label="Assignee"
                  multiple={false}
                  value={task.assignee_id ? [task.assignee_id] : []}
                  placeholder="Assign someone"
                  onChange={(ids) => void patch({ assignee_id: ids.at(-1) ?? null })}
                />
                {task.assignee_id !== me ? (
                  <Button size="sm" variant="ghost" onClick={() => void patch({ assignee_id: me }, `${task.ref} assigned to you`)}>
                    Assign to me
                  </Button>
                ) : null}
              </div>
            )}
          </Property>
          <Property label="Start date">
            {(id) => (
              <div className="tasks-due-field">
                <Input id={id} type="date" value={task.start_date ?? ""} onChange={(event) => void patch({ start_date: event.target.value || null })} />
                {task.start_date ? <IconButton icon="close" size="sm" label="Clear start date" onClick={() => void patch({ start_date: null })} /> : null}
              </div>
            )}
          </Property>
          <Property label="Due date">
            {(id) => (
              <div className="tasks-due-field">
                <Input id={id} type="date" value={task.due_date ?? ""} onChange={(event) => void patch({ due_date: event.target.value || null })} />
                {task.due_date ? <IconButton icon="close" size="sm" label="Clear due date" onClick={() => void patch({ due_date: null })} /> : null}
              </div>
            )}
          </Property>
          <div className="tasks-prop">
            <span className="tasks-prop__label">Labels</span>
            <div className="tasks-prop__value">
              <Labels task={task} onSave={(label_ids) => void patch({ label_ids })} />
            </div>
          </div>
        </div>
        <section className="tasks-panel__section" aria-labelledby="tasks-desc-title">
          <h3 className="tasks-section-title" id="tasks-desc-title">
            Description
          </h3>
          <Description task={task} onEscape={swallowEscape} onSave={(description) => patch({ description })} />
        </section>
        <Comments task={task} />
      </div>
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Delete ${task.ref}?`}
        footer={
          <>
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button variant="danger" busy={deleting} onClick={() => void remove()}>
              Delete task
            </Button>
          </>
        }
      >
        <p>“{task.title}” and its comments go away for everyone. This cannot be undone.</p>
      </Dialog>
    </>
  );
}

/**
 * A task's details beside the screen it was opened from. Esc or the close button shuts it,
 * and the screen then puts the focus back where it was.
 */
export function TaskPanel({ taskRef, onClose }: { taskRef: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const escapeTaken = useRef(false);
  const loaded = useLoad(() => tasksApi.task(taskRef), taskRef);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  const ready = loaded.data !== undefined;
  useEffect(() => {
    // The loading header goes away when the task arrives; keep the focus inside the panel.
    const element = dialog.current;
    if (ready && element && !element.contains(document.activeElement)) element.focus();
  }, [ready]);
  const title = loaded.data ? `${loaded.data.ref} ${loaded.data.title}` : taskRef;
  return (
    <dialog
      ref={dialog}
      className="tasks-panel"
      aria-label={title}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        if (escapeTaken.current) {
          escapeTaken.current = false;
          return;
        }
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      {loaded.data ? (
        <Details
          key={loaded.data.id}
          task={loaded.data}
          onClose={onClose}
          swallowEscape={() => {
            escapeTaken.current = true;
            setTimeout(() => {
              escapeTaken.current = false;
            }, 0);
          }}
        />
      ) : (
        <>
          <div className="tasks-panel__head">
            <span className="tasks-ref">{taskRef}</span>
            <span className="tasks-panel__spacer" />
            <IconButton icon="close" label="Close (Esc)" onClick={onClose} />
          </div>
          <div className="tasks-panel__body">
            {loaded.error ? (
              <EmptyState
                icon="task"
                title={loaded.error.status === 404 ? "Task not found" : isNotSetUp(loaded.error) ? "Tasks is not ready" : "Could not load the task"}
                body={loaded.error.status === 404 ? "It may have been deleted, or you cannot see its project." : loaded.error.message}
              />
            ) : (
              <Spinner label="Loading the task" />
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
