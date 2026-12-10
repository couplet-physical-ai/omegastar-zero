import { useState } from "react";

import { isIos } from "../mobile/native";
import { Button, StatusDot } from "../ui";
import { pushRuntime, usePushStatus } from "./runtime";

/**
 * Push on this iPhone: a button that asks iOS for permission and registers the device,
 * or the state it is in. `compact` shows only what still needs doing.
 */
export function PushSwitch({ compact = false }: { compact?: boolean }) {
  const status = usePushStatus();
  const [busy, setBusy] = useState(false);
  if (!isIos()) return null;
  const permission = status.state?.permission;
  const registered = status.device !== null;
  const enable = async () => {
    setBusy(true);
    await pushRuntime()?.enable();
    setBusy(false);
  };
  let body;
  if (permission === "denied") {
    body = <StatusDot tone="warn" label="Off for this app in iOS Settings → Omegastar Zero → Notifications" />;
  } else if ((permission === "granted" || permission === "provisional") && registered && !status.error) {
    if (compact) return null;
    body = <StatusDot tone="ok" label="On for this iPhone" />;
  } else if (permission === undefined) {
    return null;
  } else {
    body = (
      <>
        {status.error ? (
          <StatusDot tone="error" label={status.error} />
        ) : (
          <span className="notify-push__text">
            <span className="notify-push__title">Get notified on this iPhone</span>
            <span className="notify-push__hint">Replies, requests and mentions arrive even when the app is closed.</span>
          </span>
        )}
        <Button variant="primary" icon="bell" busy={busy} onClick={() => void enable()}>
          {status.error ? "Try again" : "Turn on"}
        </Button>
      </>
    );
  }
  return <div className={compact ? "notify-push notify-push--compact" : "notify-push"}>{body}</div>;
}
