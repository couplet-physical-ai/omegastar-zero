// The call outlives the Meetings page. The shell mounts ActiveCall once, beside the page. It owns the call's frame and,
// on any other page, a row to go back to the call or leave it. The frame's code loads only once a call starts.
import { lazy, Suspense, useEffect, useMemo, useSyncExternalStore } from "react";

import { navEntries } from "../../shell/nav";
import { useRouter } from "../../shell/router";
import { useSession } from "../../shell/session";
import { Button } from "../../ui";
import { holds } from "../../ui/form/create";
import { modules as registry } from "../registry";
import { askForCall, type CallState, callState, leaveCall, subscribeCall } from "./active";
import "./call.css";

const CallFrame = lazy(() => import("./frame"));

export function useCallState(): CallState {
  return useSyncExternalStore(subscribeCall, callState, callState);
}

export function ActiveCall() {
  const { me, modules, isAdmin } = useSession();
  const { path, navigate } = useRouter();
  const { call, stage } = useCallState();
  // The shell's own test for a module page: off on the server, admin-only or not allowed hides it.
  const meet = useMemo(
    () => navEntries(registry, modules, isAdmin ? "admin" : "member", (permission) => holds(me.permissions, me.roles, permission)).find((entry) => entry.id === "meet"),
    [modules, isAdmin, me],
  );
  // The session ends the call on sign-out and when another person signs in (session.tsx).
  // With Meetings turned off or closed to this person, the frame goes, and so does the call.
  const mine = call && meet && call.owner === me.id ? call : null;
  useEffect(() => {
    if (call && !mine) leaveCall();
  }, [call, mine]);
  if (!mine || !meet) return null;
  const back = () => {
    askForCall();
    if (path !== meet.path) navigate(meet.path);
  };
  return (
    <>
      {stage ? null : (
        <section className="meet-callbar" aria-label="Call">
          <span className="meet-callbar__dot" aria-hidden="true" />
          <p className="meet-callbar__text">In a call · {mine.title}</p>
          <div className="meet-callbar__actions">
            <Button size="sm" onClick={back}>
              Back to call
            </Button>
            <Button size="sm" variant="danger" onClick={leaveCall}>
              Leave
            </Button>
          </div>
        </section>
      )}
      <Suspense fallback={null}>
        <CallFrame call={mine} stage={stage} />
      </Suspense>
    </>
  );
}
