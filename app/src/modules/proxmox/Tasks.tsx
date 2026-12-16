import { useMemo, useState } from "react";

import { Chip, Drawer, SearchField, Select, Skeleton, StatusDot } from "../../ui";
import { errorText, useOverview, useTaskLog, useTasks } from "./data";
import { nodeName, stamp, taskWord } from "./format";
import { nodeLabel } from "./Guests";
import { LoadError, useNow } from "./parts";
import { VirtualTable, type VColumn } from "./table";
import type { PveTask } from "./types";

const duration = (task: PveTask, now: number): string => {
  if (task.starttime === null) return "–";
  const end = task.endtime ?? Math.floor(now / 1000);
  const s = Math.max(0, end - task.starttime);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

const running = (task: PveTask) => task.endtime === null || task.status === "running";

function TaskStatus({ task }: { task: PveTask }) {
  if (running(task)) return <StatusDot tone="info" label="Running" />;
  return task.ok ? <StatusDot tone="ok" label="OK" /> : <StatusDot tone="error" label="Failed" />;
}

function LogDrawer({ task, onClose }: { task: PveTask | null; onClose: () => void }) {
  const now = useNow(10_000);
  const log = useTaskLog(task ? { node: task.node, upid: task.upid } : null);
  return (
    <Drawer open={task !== null} onClose={onClose} title={task ? `${taskWord(task.type)}${task.id ? ` ${task.id}` : ""} on ${nodeName(task.node)}` : "Task log"}>
      {task ? (
        <div className="pve-stack pve-stack--tight">
          <dl className="pve-facts">
            <dt>Status</dt>
            <dd>
              <TaskStatus task={task} />
              {!task.ok && !running(task) ? <span className="pve-muted"> {task.status}</span> : null}
            </dd>
            <dt>Started</dt>
            <dd className="pve-num">{task.starttime === null ? "–" : stamp(task.starttime)}</dd>
            <dt>Ran for</dt>
            <dd className="pve-num">{duration(task, now)}</dd>
            <dt>By</dt>
            <dd>{task.user}</dd>
            <dt>Task id</dt>
            <dd className="pve-num pve-break">{task.upid}</dd>
          </dl>
          {log.error ? (
            <LoadError text={errorText(log.error)} onRetry={() => void log.refetch()} />
          ) : !log.data ? (
            <div aria-busy="true">
              <Skeleton height={200} />
            </div>
          ) : (
            <pre className="pve-log pve-log--tall" tabIndex={0} aria-label="Task log">
              {log.data.lines.map((line, i) => (
                <span key={i} className={/^(TASK )?ERROR|ERROR:/.test(line) ? "pve-log__error" : undefined}>
                  {line}
                  {"\n"}
                </span>
              ))}
            </pre>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

/** The task table's columns; the task cell opens its log. */
function taskColumns(node: string | null, now: number, onOpen: (task: PveTask) => void): VColumn<PveTask>[] {
  return [
      { id: "status", header: "Status", sortBy: (task) => (running(task) ? 0 : task.ok ? 2 : 1), width: 100, label: null, cell: (task) => <TaskStatus task={task} /> },
      {
        id: "type",
        header: "Task",
        label: null,
        wide: true,
        sortBy: (task) => taskWord(task.type),
        cell: (task) => (
          <button type="button" className={task.ok || running(task) ? "pve-pick pve-pick--row" : "pve-pick pve-pick--row pve-pick--failed"} onClick={() => onOpen(task)}>
            <span>{taskWord(task.type)}</span>
            {task.id ? <span className="pve-num pve-muted">{task.id}</span> : null}
            {!task.ok && !running(task) ? <span className="pve-fail-reason">{task.status}</span> : null}
          </button>
        ),
      },
      ...(node ? [] : [{ id: "node", header: "Node", sortBy: (task: PveTask) => nodeName(task.node), width: 120, pri: 1 as const, cell: (task: PveTask) => <span>{nodeName(task.node)}</span> }]),
      { id: "user", header: "By", sortBy: (task) => task.user, width: 104, pri: 2, cell: (task) => <span className="pve-muted">{task.user}</span> },
      { id: "start", header: "Started", sortBy: (task) => task.starttime, descFirst: true, width: 136, cell: (task) => <span className="pve-num">{task.starttime === null ? "–" : stamp(task.starttime)}</span> },
      { id: "duration", header: "Took", sortBy: (task) => (task.starttime === null ? null : (task.endtime ?? now / 1000) - task.starttime), descFirst: true, width: 84, align: "right", pri: 1, cell: (task) => <span className="pve-num">{duration(task, now)}</span> },
    ];
}

/** Tasks, newest first; failed ones say so in red and a filter shows only those. A row opens its log. */
/** `node` and `nodes` are node ids, `<cluster>/<node>`. */
export function TaskList({ node: fixed, limit = 500, compact, nodes }: { node: string | null; limit?: number; compact?: boolean; nodes?: readonly string[] }) {
  const [picked, setPicked] = useState("");
  const node = fixed ?? (picked || null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<PveTask | null>(null);
  const tasks = useTasks(node, false, limit);
  const now = useNow(10_000);
  const all = tasks.data;
  const failedCount = useMemo(() => (all ?? []).filter((task) => !task.ok && !running(task)).length, [all]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (all ?? []).filter(
      (task) =>
        (!failed || (!task.ok && !running(task))) &&
        (!q || taskWord(task.type).toLowerCase().includes(q) || task.type.includes(q) || task.id.includes(q) || task.node.includes(q) || task.user.includes(q)),
    );
  }, [all, failed, query]);
  const columns = useMemo(() => taskColumns(node, now, setOpen), [node, now]);
  if (tasks.error && !all) return <LoadError text={errorText(tasks.error)} onRetry={() => void tasks.refetch()} />;
  if (!all) {
    return (
      <div aria-busy="true" aria-label="Loading tasks">
        <Skeleton height={compact ? 160 : 400} />
      </div>
    );
  }
  return (
    <div className="pve-stack pve-stack--tight">
      <div className="pve-filters" role="toolbar" aria-label="Filter tasks">
        <Chip pressed={failed} onClick={() => setFailed((value) => !value)}>
          Failed only <span className="pve-num">{failedCount}</span>
        </Chip>
        {nodes ? (
          <Select aria-label="Node" value={picked} onChange={setPicked} options={[{ value: "", label: "Every node" }, ...nodes.map((id) => ({ value: id, label: nodeLabel(id) }))]} />
        ) : null}
        {!compact ? <SearchField value={query} onChange={setQuery} placeholder="Find a task, guest or user" className="pve-filters__search" /> : null}
      </div>
      <VirtualTable
        rows={compact ? rows.slice(0, 12) : rows}
        columns={columns}
        rowKey={(task) => task.upid}
        label={node ? `Tasks on ${nodeName(node)}` : "Tasks"}
        initialSort={[{ id: "start", desc: true }]}
        rowClass={(task) => (!task.ok && !running(task) ? "pve-row--failed" : undefined)}
        empty={<p className="pve-muted pve-none">{failed ? "No failed tasks." : "No tasks yet."}</p>}
      />
      <LogDrawer task={open} onClose={() => setOpen(null)} />
    </div>
  );
}

export function TasksView() {
  const overview = useOverview();
  const names = useMemo(() => (overview.data?.nodes ?? []).map((entry) => entry.id).toSorted(), [overview.data]);
  return (
    <>
      <h2 className="pve-sr">All tasks</h2>
      <TaskList node={null} nodes={names} />
    </>
  );
}
