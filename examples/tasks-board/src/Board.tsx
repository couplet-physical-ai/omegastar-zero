// The Tasks board: three columns over the config API `tasks`. Moving a card is one PATCH of its status.
import { useState, type FormEvent } from "react";
import { toast, useActor, useApi, useCollection, type PluginPageProps } from "@omegastar-zero/sdk";

export const API = "tasks";

export type Status = "todo" | "doing" | "done";

export interface Task {
  id: string;
  title: string;
  status: Status;
  due?: string | null;
}

export const COLUMNS: { status: Status; title: string }[] = [
  { status: "todo", title: "To do" },
  { status: "doing", title: "Doing" },
  { status: "done", title: "Done" },
];

/** The status one step left or right of `status`, or null at the edge. */
export function step(status: Status, by: -1 | 1): Status | null {
  const at = COLUMNS.findIndex((c) => c.status === status) + by;
  return COLUMNS[at]?.status ?? null;
}

const message = (e: unknown) => (e as { message?: string }).message ?? "That did not work";

export default function Board({ node }: PluginPageProps) {
  const me = useActor();
  const tasks = useCollection<Task>(API, { limit: 200 });
  const api = useApi(API);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      tasks.refresh();
    } catch (e) {
      toast(message(e), { tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    void run(async () => {
      await api.create({ title: title.trim() });
      setTitle("");
    });
  }

  if (tasks.error?.status === 404) {
    return (
      <section style={{ padding: 24 }}>
        <h1>{node.title ?? "Tasks board"}</h1>
        <p>
          Create the config API first: <code>omzero api POST /api/v1/platform/apis --data @apis/tasks.json</code>
        </p>
      </section>
    );
  }

  return (
    <section style={{ padding: 24, display: "grid", gap: 16 }}>
      <header>
        <h1 style={{ margin: 0 }}>{node.title ?? "Tasks board"}</h1>
        {me ? <p style={{ margin: 0, color: "var(--muted)" }}>New tasks are assigned to {me.name}.</p> : null}
      </header>
      <form onSubmit={add} style={{ display: "flex", gap: 8, maxWidth: 520 }}>
        <input className="ui-input" aria-label="New task" placeholder="New task" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit" className="ui-btn ui-btn--primary" disabled={busy || !title.trim()}>
          Add
        </button>
      </form>
      {tasks.error ? <p>Could not load the tasks: {tasks.error.message}</p> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 16 }}>
        {COLUMNS.map((column) => {
          const cards = tasks.items.filter((t) => t.status === column.status);
          return (
            <div key={column.status}>
              <h2 style={{ fontSize: "var(--fs-md)", margin: "0 0 8px" }}>
                {column.title} <span style={{ color: "var(--muted)" }}>{cards.length}</span>
              </h2>
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {cards.map((task) => {
                  const back = step(task.status, -1);
                  const next = step(task.status, 1);
                  return (
                    <li key={task.id} style={{ padding: "8px 0", borderBottom: "1px solid var(--hairline)", display: "flex", gap: 8, alignItems: "center" }}>
                      <span style={{ flex: 1 }}>{task.title}</span>
                      {back ? (
                        <button type="button" className="ui-btn ui-btn--sm" disabled={busy} aria-label={`Move ${task.title} back`} onClick={() => void run(() => api.update(task.id, { status: back }))}>
                          ←
                        </button>
                      ) : null}
                      {next ? (
                        <button type="button" className="ui-btn ui-btn--sm" disabled={busy} aria-label={`Move ${task.title} on`} onClick={() => void run(() => api.update(task.id, { status: next }))}>
                          →
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
      {tasks.more ? (
        <button type="button" className="ui-btn" onClick={tasks.next}>
          Load more
        </button>
      ) : null}
    </section>
  );
}
