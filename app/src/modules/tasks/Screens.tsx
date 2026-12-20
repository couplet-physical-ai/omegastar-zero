import type { ApiError } from "../../api/client";
import { useRouter } from "../../shell/router";
import { Button, EmptyState, ModuleNotReady, useRetryWhile } from "../../ui";
import { useTurnModuleOn } from "../../ui/moduleSwitch";

export type SetupState = "absent" | "off" | "engine";

/** What Tasks does, in the line under its title while it cannot open. */
export const ABOUT = "Projects, boards and the work each person has to do.";
/** How often a Tasks engine that does not answer is asked again; tests shorten it. */
export const readyTiming = { retryMs: 5000 };

const noop = () => undefined;

/** Tasks' page while it cannot open: not installed yet, turned off in module settings, or its engine is starting. */
export function NotSetUp({ state, isAdmin, retry }: { state: SetupState; isAdmin: boolean; retry?: () => void }) {
  const { navigate } = useRouter();
  const turnOn = useTurnModuleOn("tasks", "Tasks");
  useRetryWhile(state === "engine" && retry !== undefined, retry ?? noop, readyTiming.retryMs);
  if (state === "absent") {
    return (
      <ModuleNotReady
        title="Tasks"
        about={ABOUT}
        icon="task"
        className="tasks-screen"
        state="not_installed"
        admin={isAdmin}
        action={{ label: "Install Tasks", onClick: () => navigate("/settings/modules") }}
        note={isAdmin ? "Tasks installs from Settings, Modules: find Tasks and switch it on." : undefined}
      />
    );
  }
  if (state === "off") {
    return <ModuleNotReady title="Tasks" about={ABOUT} icon="task" className="tasks-screen" state="off" admin={isAdmin} action={turnOn} note="Projects and tasks are kept while it is off." />;
  }
  return (
    <ModuleNotReady
      title="Tasks"
      about={ABOUT}
      icon="task"
      className="tasks-screen"
      state="starting"
      admin={isAdmin}
      action={retry ? { label: "Try again", onClick: retry } : undefined}
      note={isAdmin ? "A first start takes about a minute. If it stays like this, check the Tasks status and logs in Settings, Modules." : undefined}
    />
  );
}

export function LoadError({ error, retry, what }: { error: ApiError; retry: () => void; what: string }) {
  return (
    <div role="alert">
      <EmptyState icon="close" title={`Could not load ${what}`} body={error.message} action={<Button onClick={retry}>Try again</Button>} />
    </div>
  );
}
