import type { ApiError } from "../../api/client";
import { useRouter } from "../../shell/router";
import { Button, EmptyState } from "../../ui";

export type SetupState = "absent" | "off" | "engine";

/** Why Tasks cannot open, in the words an admin or a member needs. */
export function setupMessage(state: SetupState, isAdmin: boolean): { title: string; body: string; steps: string[] } {
  if (state === "off") {
    return isAdmin
      ? { title: "Tasks is turned off", body: "Turn it on and everyone on this server can plan projects and track work here.", steps: ["Open Settings, then Modules.", "Switch Tasks on."] }
      : { title: "Tasks is turned off", body: "Ask an admin to turn Tasks on in Settings.", steps: [] };
  }
  if (state === "engine") {
    return isAdmin
      ? {
          title: "Tasks is starting or stopped",
          body: "The Tasks module is on, but its task engine is not answering yet. A first start takes about a minute.",
          steps: ["Wait a minute, then try again.", "If it stays like this, open Settings, then Modules, and check the Tasks status and logs."],
        }
      : { title: "Tasks is not ready yet", body: "The server is still starting Tasks. Try again in a minute, or ask an admin.", steps: [] };
  }
  return isAdmin
    ? {
        title: "Tasks is not set up on this server",
        body: "Set it up once and everyone on this server can plan projects and track work here.",
        steps: ["Open Settings, then Modules.", "Find Tasks and switch it on. The server installs and starts the task engine by itself."],
      }
    : { title: "Tasks is not set up on this server", body: "Ask an admin to set up Tasks in Settings.", steps: [] };
}

export function NotSetUp({ state, isAdmin, retry }: { state: SetupState; isAdmin: boolean; retry?: () => void }) {
  const { navigate } = useRouter();
  const message = setupMessage(state, isAdmin);
  return (
    <section className="tasks-screen tasks-setup" aria-labelledby="tasks-setup-title">
      <h1 className="ui-visually-hidden">Tasks</h1>
      <div className="tasks-setup__card">
        <EmptyState
          icon="task"
          title={<span id="tasks-setup-title">{message.title}</span>}
          body={message.body}
          action={
            <div className="tasks-setup__actions">
              {isAdmin ? (
                <Button variant="primary" icon="settings" onClick={() => navigate("/settings/modules")}>
                  Open module settings
                </Button>
              ) : null}
              {retry ? <Button onClick={retry}>Try again</Button> : null}
            </div>
          }
        />
        {message.steps.length ? (
          <div className="tasks-setup__steps">
            <h2 className="tasks-setup__steps-title">{state === "engine" ? "What to do" : "How to turn it on"}</h2>
            <ol>
              {message.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function LoadError({ error, retry, what }: { error: ApiError; retry: () => void; what: string }) {
  return (
    <div role="alert">
      <EmptyState icon="close" title={`Could not load ${what}`} body={error.message} action={<Button onClick={retry}>Try again</Button>} />
    </div>
  );
}
