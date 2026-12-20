// The uploads of this page in a small panel at the bottom: progress, a name already taken, failures and cancel.
// A long name gives way in its middle, so its extension stays in sight.
import { type DragEvent, useRef, useState } from "react";

import { Button, IconButton, StatusDot } from "../../ui";
import { driveApi } from "./api";
import { formatBytes, nextFreeName, plural } from "./format";
import { type UploadQueue, type UploadTask, uploads, useUploads } from "./upload";

function percent(task: UploadTask): number {
  if (!task.size) return task.state === "done" ? 100 : 0;
  return Math.min(100, Math.floor((task.sent / task.size) * 100));
}

/** The name, its end (the extension) kept whole: a long name loses letters before it. */
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const cut = dot > 0 && dot < name.length - 1 ? dot : name.length;
  return (
    <span className="drive-upload__name" title={name}>
      <span className="drive-upload__stem">{name.slice(0, cut)}</span>
      {cut < name.length ? <span className="drive-upload__ext">{name.slice(cut)}</span> : null}
    </span>
  );
}

/** What the panel's head reports: uploads running, else choices to make, else how the uploads ended. */
export interface UploadsSummary {
  kind: "running" | "choice" | "ended";
  running: number;
  choices: number;
  done: number;
  failed: number;
  canceled: number;
}

export function summarize(tasks: readonly UploadTask[]): UploadsSummary {
  const count = (...states: UploadTask["state"][]) => tasks.filter((task) => states.includes(task.state)).length;
  const running = count("uploading", "waiting");
  const choices = count("conflict");
  const kind = running ? "running" : choices ? "choice" : "ended";
  return { kind, running, choices, done: count("done"), failed: count("failed"), canceled: count("canceled") };
}

function titleOf(summary: UploadsSummary): string {
  if (summary.kind === "running") return `Uploading ${plural(summary.running, "file")}`;
  if (summary.kind === "choice") return `${plural(summary.choices, "upload")} ${summary.choices === 1 ? "waits" : "wait"} for your choice`;
  const ended = [
    [summary.done, "done"],
    [summary.failed, "failed"],
    [summary.canceled, "canceled"],
  ] as const;
  const said = ended.filter(([n]) => n > 0).map(([n, word], index) => (index === 0 ? `${plural(n, "upload")} ${word}` : `${n} ${word}`));
  return said.length ? said.join(", ") : "Uploads";
}

function Row({ task, queue }: { task: UploadTask; queue: UploadQueue }) {
  const keepBoth = async () => {
    const page = await driveApi.items(task.driveId, task.parentId).catch(() => null);
    const taken = new Set((page?.items ?? []).map((item) => item.name.toLowerCase()));
    queue.rename(task.key, nextFreeName(task.name, (name) => taken.has(name.toLowerCase())));
  };
  let status;
  switch (task.state) {
    case "waiting":
      status = <span className="drive-muted">Waiting</span>;
      break;
    case "uploading":
      status = !task.uploadId ? <span className="drive-muted">Starting</span> : (
        <span className="drive-upload__progress">
          <progress max={100} value={percent(task)} aria-label={`${task.name} uploaded`} />
          <span className="drive-muted drive-num">{percent(task)}%</span>
        </span>
      );
      break;
    case "done":
      status = <StatusDot tone="ok" label="Uploaded" />;
      break;
    case "canceled":
      status = <span className="drive-muted">Canceled</span>;
      break;
    case "conflict":
      status = <span className="drive-muted">A file with this name is already there.</span>;
      break;
    default:
      status = <StatusDot tone="error" label={task.error ?? "Failed"} />;
  }
  return (
    <li className={task.state === "conflict" ? "drive-upload drive-upload--choice" : "drive-upload"}>
      <FileName name={task.name} />
      <span className="drive-muted drive-small drive-num">{formatBytes(task.size)}</span>
      <span className="drive-upload__status">{status}</span>
      <span className="drive-upload__actions">
        {task.state === "conflict" ? (
          <>
            <Button size="sm" onClick={() => queue.replace(task.key)}>
              Replace
            </Button>
            <Button size="sm" onClick={() => void keepBoth()}>
              Keep both
            </Button>
          </>
        ) : null}
        {task.state === "failed" ? (
          <Button size="sm" onClick={() => queue.retry(task.key)}>
            Try again
          </Button>
        ) : null}
        {task.state === "uploading" || task.state === "waiting" || task.state === "failed" || task.state === "conflict" ? (
          <IconButton icon="close" size="sm" label={`Cancel ${task.name}`} onClick={() => void queue.cancel(task.key)} />
        ) : null}
      </span>
    </li>
  );
}

/** The panel; it shows while there are uploads and can fold to one line. */
export function UploadPanel({ queue = uploads }: { queue?: UploadQueue }) {
  const tasks = useUploads(queue);
  const [folded, setFolded] = useState(false);
  if (!tasks.length) return null;
  const summary = summarize(tasks);
  const running = summary.kind === "running";
  return (
    <section className="drive-uploads" aria-label="Uploads">
      <header className="drive-uploads__head">
        <h2 className="drive-uploads__title" aria-live="polite" data-summary={summary.kind}>
          {titleOf(summary)}
        </h2>
        {!running ? (
          <Button size="sm" variant="ghost" onClick={() => queue.clear()}>
            Clear
          </Button>
        ) : null}
        <IconButton icon={folded ? "chevronDown" : "arrowDown"} size="sm" label={folded ? "Show uploads" : "Fold uploads"} aria-expanded={!folded} onClick={() => setFolded((was) => !was)} />
      </header>
      {folded ? null : (
        <ul className="drive-uploads__list">
          {tasks.map((task) => (
            <Row key={task.key} task={task} queue={queue} />
          ))}
        </ul>
      )}
    </section>
  );
}

const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** Files dragged in from the computer: `over` while they hover, `onDrop` with the files. Off when `enabled` is false. */
export function useFileDrop(enabled: boolean, onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  return {
    over: enabled && over,
    handlers: {
      onDragEnter: (event: DragEvent) => {
        if (!enabled || !hasFiles(event)) return;
        event.preventDefault();
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (event: DragEvent) => {
        if (!enabled || !hasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: (event: DragEvent) => {
        if (!enabled || !hasFiles(event)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        if (!enabled) return;
        event.preventDefault();
        depth.current = 0;
        setOver(false);
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length) onFiles(files);
      },
    },
  };
}
