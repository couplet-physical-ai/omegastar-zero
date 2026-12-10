// The Greetings page: greetings you sent or received, and a form to greet someone.
// Calls go to /api/v1/hello/* through the app as the signed-in person; the server proxies them to the service.
import { type FormEvent, useState } from "react";
import { coreRequest, type PluginPageProps, toast, useCoreQuery } from "@omegastar-zero/sdk";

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

interface Person {
  id: string;
  name: string;
  email: string;
}

const failure = (e: unknown) => (e as { message?: string }).message ?? "That did not work";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function Greetings({ node }: PluginPageProps) {
  const greetings = useCoreQuery<{ items: Greeting[]; caller: Caller }>("/hello/greetings", { limit: 50 });
  const people = useCoreQuery<{ items: Person[] }>("/people", { limit: 200 });
  const [to, setTo] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const caller = greetings.data?.caller;
  const mayGreet = caller?.permissions.some((p) => p === "hello:greet" || p === "hello:admin") ?? false;

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!to || !message.trim()) return;
    setBusy(true);
    try {
      await coreRequest("POST", "/hello/greetings", { to, message: message.trim() });
      setMessage("");
      toast("Greeting sent", { tone: "good" });
      greetings.refresh();
    } catch (e) {
      toast(failure(e), { tone: "bad" });
    } finally {
      setBusy(false);
    }
  }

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
      <form onSubmit={(e) => void send(e)} style={{ display: "grid", gap: 8, gridTemplateColumns: "minmax(0, 220px) minmax(0, 1fr) auto" }}>
        <select className="ui-select" aria-label="Who to greet" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Someone…</option>
          {(people.data?.items ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <input className="ui-input" aria-label="Message" placeholder="Say hello" maxLength={500} value={message} onChange={(e) => setMessage(e.target.value)} />
        <button type="submit" className="ui-btn ui-btn--primary" disabled={busy || !to || !message.trim()}>
          Send
        </button>
      </form>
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
