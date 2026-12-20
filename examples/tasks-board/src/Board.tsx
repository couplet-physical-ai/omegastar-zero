// The Tasks board: three columns over the config API `tasks`. Moving a card is one PATCH of its status.
// Deleting one asks first, in the app's own dialog.
import { useState } from "react";
import {
  Form,
  FormDialog,
  formKey,
  SubmitButton,
  TextField,
  toast,
  useActor,
  useApi,
  useCollection,
  useForm,
  type PluginPageProps,
} from "@omegastar-zero/sdk";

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
  const [busy, setBusy] = useState(false);
  const form = useForm({
    formKey: formKey(API, "new"),
    initial: { title: "" },
    rules: { title: { required: true, maxLength: 200 } },
    afterSuccess: "reset",
    onSubmit: (values: { title: string }) => api.create({ title: values.title.trim() }),
    onSuccess: () => tasks.refresh(),
  });

  const [doomed, setDoomed] = useState<Task | null>(null);
  const removal = useForm({
    formKey: formKey(API, "delete"),
    initial: {},
    onSubmit: () => (doomed ? api.remove(doomed.id) : Promise.resolve()),
    onSuccess: () => {
      setDoomed(null);
      tasks.refresh();
    },
  });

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
      {/* The field takes the row's width, also on a phone; Add sits on the field's line.
          The form lays its children out in a column (ui-form), so the row is a ui-toolbar inside it. */}
      <Form form={form} aria-label="Add a task">
        <div className="ui-toolbar">
          <div style={{ flex: "1 1 240px", minWidth: 0 }}>
            <TextField name="title" label="New task" placeholder="What needs doing" />
          </div>
          <div style={{ alignSelf: "flex-end" }}>
            <SubmitButton>Add</SubmitButton>
          </div>
        </div>
      </Form>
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
                      <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy} aria-label={`Delete ${task.title}`} onClick={() => setDoomed(task)}>
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      <FormDialog
        form={removal}
        open={doomed !== null}
        title={`Delete ${doomed?.title ?? "this task"}?`}
        submit="Delete"
        danger
        onClose={() => setDoomed(null)}
      >
        <p>The task leaves the board for everyone. This cannot be undone.</p>
      </FormDialog>
      {tasks.more ? (
        <button type="button" className="ui-btn" onClick={tasks.next} style={{ marginTop: "var(--s-4)" }}>
          Load more
        </button>
      ) : null}
    </section>
  );
}
