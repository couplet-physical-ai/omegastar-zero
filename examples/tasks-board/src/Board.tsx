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

  const heading = (
    <header className="ui-page-header">
      <div>
        <h1 className="ui-page-header__title">{node.title ?? "Tasks board"}</h1>
        {me ? <p className="ui-page-header__description">New tasks are assigned to {me.name}.</p> : null}
      </div>
    </header>
  );

  if (tasks.error?.status === 404) {
    return (
      <section>
        {heading}
        <p>
          Create the config API first: <code>omzero api POST /api/v1/platform/apis --data @apis/tasks.json</code>
        </p>
      </section>
    );
  }

  // The app's page bar, toolbar, cards and group headers (ui-* classes and design tokens) style the board.
  return (
    <section>
      {heading}
      <form onSubmit={add} className="ui-toolbar" style={{ maxWidth: 520 }}>
        <input className="ui-input" aria-label="New task" placeholder="New task" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} style={{ flex: 1, width: "auto" }} />
        <button type="submit" className="ui-btn ui-btn--primary" disabled={busy || !title.trim()}>
          Add
        </button>
      </form>
      {tasks.error ? <p className="ui-field__error">Could not load the tasks: {tasks.error.message}</p> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "var(--s-3)", alignItems: "start" }}>
        {COLUMNS.map((column) => {
          const cards = tasks.items.filter((t) => t.status === column.status);
          return (
            <section key={column.status} className="ui-card" style={{ overflow: "hidden" }}>
              <h2 className="ui-group" style={{ margin: 0, borderRadius: 0, borderBottom: "var(--hair) solid var(--hairline-soft)" }}>
                <span>{column.title}</span>
                <span className="ui-group__count">{cards.length}</span>
              </h2>
              <ul style={{ listStyle: "none", margin: 0, padding: "var(--s-1) 0" }}>
                {cards.length === 0 ? <li style={{ padding: "10px var(--s-3)", color: "var(--muted)", fontSize: "var(--fs-sm)" }}>Nothing here</li> : null}
                {cards.map((task) => {
                  const back = step(task.status, -1);
                  const next = step(task.status, 1);
                  return (
                    <li key={task.id} style={{ minHeight: "var(--row-h)", padding: "4px var(--s-2) 4px var(--s-3)", display: "flex", gap: 4, alignItems: "center" }}>
                      <span style={{ flex: 1 }}>{task.title}</span>
                      {back ? (
                        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy} aria-label={`Move ${task.title} back`} onClick={() => void run(() => api.update(task.id, { status: back }))}>
                          ←
                        </button>
                      ) : null}
                      {next ? (
                        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy} aria-label={`Move ${task.title} on`} onClick={() => void run(() => api.update(task.id, { status: next }))}>
                          →
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      {tasks.more ? (
        <button type="button" className="ui-btn" onClick={tasks.next} style={{ marginTop: "var(--s-4)" }}>
          Load more
        </button>
      ) : null}
    </section>
  );
}
