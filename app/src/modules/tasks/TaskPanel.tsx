import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ApiError } from "../../api/client";
import { useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import {
  Avatar,
  Button,
  Chip,
  Dialog,
  EmptyState,
  FieldError,
  FormDialog,
  formKey,
  FormStatus,
  IconButton,
  Input,
  MentionInput,
  MentionText,
  PeoplePicker,
  readDraft,
  Select,
  Spinner,
  SubmitButton,
  useCreateEntry,
  useForm,
  useToast,
} from "../../ui";
import { personCreator } from "../people/creators";
import { useSaveTask } from "./actions";
import { isNotSetUp, tasksApi } from "./api";
import { labelCreator, useMayWrite } from "./creators";
import { usePeople, useTaskChanges, useTasks } from "./data";
import { LabelManager } from "./LabelManager";
import { bound } from "./parts";
import { projectPath } from "./Projects";
import { commentBody, taskTitle } from "./rules";
import { assigneesOf, orderStatuses, PRIORITIES, timeAgo } from "./state";
import type { Comment, Label, Link, Priority, Status, Task, TaskPatch } from "./types";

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

/** Sends one change to a task and lets a failure throw, so the form that asked keeps what was typed. */
function useSendTask(task: Task) {
  const { publish } = useTasks();
  return async (patch: TaskPatch) => {
    const saved = await tasksApi.update(task.ref, patch);
    publish({ kind: "saved", task: saved });
    return saved;
  };
}

function TitleField({ task, onEscape }: { task: Task; onEscape: () => void }) {
  const send = useSendTask(task);
  const form = useForm({
    formKey: formKey("tasks", "title", task.id),
    initial: { title: task.title },
    rules: { title: taskTitle },
    // Someone else's rename shows here until this person types.
    followInitial: true,
    onSubmit: (values: { title: string }) => send({ title: values.title.trim() }),
  });
  const field = form.input("title");
  const commit = () => {
    if (!form.dirty || form.submitting) return;
    if (!form.values.title.trim()) form.discard();
    else void form.submit();
  };
  return (
    <form {...form.formProps} className="tasks-panel__title-form">
      <FormStatus form={form} summary="never" />
      <textarea
        {...field}
        className="tasks-panel__title"
        aria-label="Title"
        rows={1}
        onChange={(event) => form.set("title", event.target.value.replace(/\n/g, " "))}
        onBlur={() => {
          field.onBlur();
          commit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape" && form.dirty) {
            event.preventDefault();
            event.stopPropagation();
            onEscape();
            form.discard();
          }
        }}
      />
      <FieldError field={bound(form.field("title"))} />
    </form>
  );
}

function DescriptionEditor({ task, onDone, onEscape }: { task: Task; onDone: () => void; onEscape: () => void }) {
  const send = useSendTask(task);
  const form = useForm({
    formKey: formKey("tasks", "description", task.id),
    initial: { description: task.description },
    onSubmit: (values: { description: string }) => send({ description: values.description }),
    onSuccess: onDone,
  });
  const field = form.field("description");
  return (
    <form {...form.formProps} className="tasks-desc tasks-desc--editing">
      <FormStatus form={form} summary="never" />
      <MentionInput
        id={field.id}
        name={field.name}
        className="tasks-desc__input"
        aria-label="Description"
        aria-invalid={field.error ? true : undefined}
        aria-describedby={field.describedBy}
        value={field.value}
        rows={6}
        autoFocus
        placeholder="Add details. Type @ to mention someone."
        onChange={field.onChange}
        onKeyDown={(event) => {
          if (isSubmitKey(event)) {
            event.preventDefault();
            void form.submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onEscape();
            form.discard();
            onDone();
          }
        }}
      />
      <FieldError field={bound(field)} />
      <div className="tasks-desc__actions">
        <span className="tasks-hint">Ctrl + Enter saves, Esc cancels</span>
        <Button
          size="sm"
          disabled={form.submitting}
          onClick={() => {
            form.discard();
            onDone();
          }}
        >
          Cancel
        </Button>
        <SubmitButton form={form} size="sm">
          Save
        </SubmitButton>
      </div>
    </form>
  );
}

function Description({ task, onEscape }: { task: Task; onEscape: () => void }) {
  const { navigate } = useRouter();
  // An edit left unsaved opens again where it was.
  const [editing, setEditing] = useState(() => readDraft(formKey("tasks", "description", task.id)) !== null);
  const editButton = useRef<HTMLSpanElement>(null);
  const stop = () => {
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.querySelector("button")?.focus());
  };
  if (editing) return <DescriptionEditor task={task} onDone={stop} onEscape={onEscape} />;
  return (
    <div className="tasks-desc">
      {task.description.trim() ? (
        <div className="tasks-desc__text">
          <MentionText text={task.description} onOpen={navigate} />
        </div>
      ) : null}
      <span ref={editButton}>
        <Button size="sm" variant="ghost" icon={task.description.trim() ? undefined : "plus"} onClick={() => setEditing(true)}>
          {task.description.trim() ? "Edit description" : "Add description"}
        </Button>
      </span>
    </div>
  );
}

function Labels({ task, onSave }: { task: Task; onSave: (ids: string[]) => void }) {
  const { labels } = useTasks();
  const chosen = new Set(task.labels.map((label) => label.id));
  const all = [...labels, ...task.labels.filter((label) => !labels.some((known) => known.id === label.id))];
  const toggle = (id: string) => onSave(chosen.has(id) ? [...chosen].filter((other) => other !== id) : [...chosen, id]);
  const entry = useCreateEntry(labelCreator, (label: Label) => {
    if (!chosen.has(label.id)) onSave([...chosen, label.id]);
  });
  const mayEdit = useMayWrite();
  const [managing, setManaging] = useState(false);
  return (
    <div className="tasks-label-picker" role="group" aria-label="Labels">
      {all.map((label) => (
        <Chip key={label.id} pressed={chosen.has(label.id)} onClick={() => toggle(label.id)}>
          <span className="tasks-label__dot" style={{ background: label.color || "var(--neutral)" }} aria-hidden="true" />
          {label.name}
        </Chip>
      ))}
      {entry.allowed ? (
        <Button size="sm" variant="ghost" icon="plus" onClick={() => entry.start()}>
          {entry.label}
        </Button>
      ) : null}
      {entry.dialog}
      {mayEdit && labels.length ? (
        <Button size="sm" variant="ghost" onClick={() => setManaging(true)}>
          Edit labels
        </Button>
      ) : null}
      {managing ? <LabelManager onClose={() => setManaging(false)} /> : null}
    </div>
  );
}

function RemoveLink({ task, link, onClose, onRemoved }: { task: Task; link: Link; onClose: () => void; onRemoved: (link: Link) => void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => tasksApi.removeLink(task.ref, link.id),
    onSuccess: () => {
      onRemoved(link);
      onClose();
    },
  });
  return createPortal(
    <FormDialog
      danger
      form={form}
      title="Remove this link?"
      description={`${link.title || link.url} stays where it is; only the link from ${task.ref} goes.`}
      submit="Remove link"
      onClose={onClose}
    />,
    document.body,
  );
}

function RemoveComment({ comment, onClose, onRemoved }: { comment: Comment; onClose: () => void; onRemoved: (comment: Comment) => void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => tasksApi.removeComment(comment.id),
    onSuccess: () => {
      onRemoved(comment);
      onClose();
    },
  });
  return createPortal(
    <FormDialog danger form={form} title="Delete this comment?" description="It goes away for everyone. This cannot be undone." submit="Delete comment" onClose={onClose} />,
    document.body,
  );
}

/** The web pages a task links to; people who may edit the task can remove one. */
function Links({ task, onRemoved }: { task: Task; onRemoved: (link: Link) => void }) {
  const mayEdit = useMayWrite();
  const [removing, setRemoving] = useState<Link | null>(null);
  if (!task.links.length) return null;
  return (
    <section className="tasks-panel__section" aria-labelledby="tasks-links-title">
      <h3 className="tasks-section-title" id="tasks-links-title">
        Links <span className="tasks-group__count">{task.links.length}</span>
      </h3>
      <ul className="tasks-links">
        {task.links.map((link) => (
          <li key={link.id} className="tasks-link">
            <a href={link.url} target="_blank" rel="noreferrer noopener" className="tasks-link__anchor">
              {link.title || link.url}
            </a>
            {mayEdit ? <IconButton icon="trash" size="sm" label={`Remove link ${link.title || link.url}`} onClick={() => setRemoving(link)} /> : null}
          </li>
        ))}
      </ul>
      {removing ? <RemoveLink task={task} link={removing} onClose={() => setRemoving(null)} onRemoved={onRemoved} /> : null}
    </section>
  );
}

function Comments({ task }: { task: Task }) {
  const { me } = useTasks();
  const { navigate } = useRouter();
  const loaded = useLoad(() => tasksApi.comments(task.ref), task.ref);
  const [comments, setComments] = useState<Comment[] | null>(null);
  const [source, setSource] = useState(loaded.data);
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
  const form = useForm({
    formKey: formKey("tasks", "comment", task.id),
    initial: { body: "" },
    rules: { body: commentBody },
    afterSuccess: "reset",
    onSubmit: (values: { body: string }) => tasksApi.comment(task.ref, values.body.trim()),
    onSuccess: (comment) => setComments((all) => [...(all ?? []), comment]),
  });
  const body = form.field("body");
  const [removing, setRemoving] = useState<Comment | null>(null);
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
                      <IconButton icon="trash" size="sm" label="Delete comment" onClick={() => setRemoving(comment)} />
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
      <form {...form.formProps} className="tasks-composer">
        <FormStatus form={form} summary="never" />
        <MentionInput
          id={body.id}
          name={body.name}
          aria-label="New comment"
          required={body.required}
          aria-required={body.required || undefined}
          aria-invalid={body.error ? true : undefined}
          aria-describedby={body.describedBy}
          value={body.value}
          rows={2}
          placeholder="Write a comment. Type @ to mention someone."
          onChange={body.onChange}
          onKeyDown={(event) => {
            if (isSubmitKey(event)) {
              event.preventDefault();
              void form.submit();
            }
          }}
        />
        <FieldError field={bound(body)} />
        <div className="tasks-composer__actions">
          <span className="tasks-hint">Ctrl + Enter sends</span>
          <SubmitButton form={form} size="sm">
            Comment
          </SubmitButton>
        </div>
      </form>
      {removing ? (
        <RemoveComment
          comment={removing}
          onClose={() => setRemoving(null)}
          onRemoved={(gone) => setComments((all) => (all ?? []).filter((other) => other.id !== gone.id))}
        />
      ) : null}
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
  const assignees = assigneesOf(task);
  // A server before 0.3.0 sends no `assignee_ids` and takes one assignee.
  const several = task.assignee_ids !== undefined;
  const assign = (ids: string[], message?: string) =>
    void patch(several ? { assignee_ids: ids } : { assignee_id: ids.at(-1) ?? null }, message);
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
        <TitleField task={task} onEscape={swallowEscape} />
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
          <Property label={several ? "Assignees" : "Assignee"}>
            {(id) => (
              <div className="tasks-assign">
                <PeoplePicker
                  id={id}
                  label={several ? "Assignees" : "Assignee"}
                  multiple={several}
                  value={assignees}
                  placeholder={several ? "Assign people" : "Assign someone"}
                  create={personCreator}
                  onChange={(ids) => assign(ids)}
                />
                {!assignees.includes(me) ? (
                  <Button size="sm" variant="ghost" onClick={() => assign([...assignees, me], `${task.ref} assigned to you`)}>
                    Assign to me
                  </Button>
                ) : null}
              </div>
            )}
          </Property>
          <Property label="Start date">
            {(id) => (
              <div className="tasks-due-field">
                <Input id={id} type="date" value={task.start_date ?? ""} data-empty={task.start_date ? undefined : ""} onChange={(event) => void patch({ start_date: event.target.value || null })} />
                {task.start_date ? <IconButton icon="close" size="sm" label="Clear start date" onClick={() => void patch({ start_date: null })} /> : <span className="tasks-due-field__empty" aria-hidden="true">No date</span>}
              </div>
            )}
          </Property>
          <Property label="Due date">
            {(id) => (
              <div className="tasks-due-field">
                <Input id={id} type="date" value={task.due_date ?? ""} data-empty={task.due_date ? undefined : ""} onChange={(event) => void patch({ due_date: event.target.value || null })} />
                {task.due_date ? <IconButton icon="close" size="sm" label="Clear due date" onClick={() => void patch({ due_date: null })} /> : <span className="tasks-due-field__empty" aria-hidden="true">No date</span>}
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
          <Description task={task} onEscape={swallowEscape} />
        </section>
        <Links
          task={task}
          onRemoved={(link) => {
            const next = { ...task, links: task.links.filter((other) => other.id !== link.id) };
            setTask(next);
            publish({ kind: "saved", task: next });
            announce(`Removed a link from ${task.ref}`);
          }}
        />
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
        // A dialog opened from the panel (a confirm, Edit labels) sends its Escape through React's tree too.
        if (event.target !== event.currentTarget) return;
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
