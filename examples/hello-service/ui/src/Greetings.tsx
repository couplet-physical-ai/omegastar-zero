// The Greetings page: greetings you sent or received, and a form to greet someone.
// Calls go to /api/v1/hello/* through the app as the signed-in person; the server proxies them to the service.
import { coreRequest, Form, formKey, PickerField, type PluginPageProps, SubmitButton, TextField, toast, useCoreQuery, useForm } from "@omegastar-zero/sdk";

interface Greeting {
  id: string;
  from_id: string;
  from_name: string;
  to_name: string;
  message: string;
  created_at: string;
}

interface Caller {
  id: string;
  name: string;
  type: string;
  permissions: string[];
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function Greetings({ node }: PluginPageProps) {
  const greetings = useCoreQuery<{ items: Greeting[]; caller: Caller }>("/hello/greetings", { limit: 50 });
  const caller = greetings.data?.caller;
  const mayGreet = caller?.permissions.some((p) => p === "hello:greet" || p === "hello:admin") ?? false;
  const form = useForm({
    formKey: formKey("greetings", "new"),
    initial: { to: "", message: "" },
    rules: { to: { required: true, label: "Who to greet" }, message: { required: true, maxLength: 500 } },
    afterSuccess: "reset",
    onSubmit: (values: { to: string; message: string }) => coreRequest("POST", "/hello/greetings", { to: values.to, message: values.message.trim() }),
    onSuccess: () => {
      toast("Greeting sent", { tone: "good" });
      greetings.refresh();
    },
  });

  return (
    <section style={{ padding: 24, display: "grid", gap: 20, maxWidth: 720 }}>
      <header style={{ display: "grid", gap: 4 }}>
        <h1 style={{ margin: 0 }}>{node.title ?? "Greetings"}</h1>
        {caller ? (
          <p style={{ margin: 0, color: "var(--muted)" }}>
            The Hello service sees you as {caller.name} ({caller.type}), with {caller.permissions.join(", ") || "no permissions"}.
          </p>
        ) : null}
      </header>
      <Form form={form} aria-label="Greet someone">
        <PickerField name="to" label="Who to greet" multiple={false} />
        <TextField name="message" label="Message" placeholder="Say hello" />
        <SubmitButton disabled={!mayGreet}>Send</SubmitButton>
      </Form>
      {caller && !mayGreet ? (
        <p style={{ margin: 0, color: "var(--muted)" }}>Sending needs the hello:greet permission; an admin can grant it under Access.</p>
      ) : null}
      {greetings.error ? <p style={{ margin: 0 }}>{greetings.error.message}</p> : null}
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid" }}>
        {(greetings.data?.items ?? []).map((g) => (
          <li key={g.id} style={{ padding: "12px 0", borderTop: "1px solid var(--hairline)", display: "grid", gap: 2 }}>
            <span>
              <strong>{g.from_id === caller?.id ? "You" : g.from_name}</strong> to <strong>{g.to_name}</strong>
            </span>
            <span>{g.message}</span>
            <span style={{ color: "var(--muted)", fontSize: "var(--fs-sm)" }}>{when(g.created_at)}</span>
          </li>
        ))}
        {greetings.data && greetings.data.items.length === 0 ? <li style={{ color: "var(--muted)" }}>No greetings yet.</li> : null}
      </ul>
    </section>
  );
}
