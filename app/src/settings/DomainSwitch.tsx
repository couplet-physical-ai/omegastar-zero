import { useState } from "react";

import { inTauri } from "../api/tauri";
import { desktop } from "../host";
import { useAsync } from "../platform/useAsync";
import { errorText } from "../setup/screens";
import { Button, GroupHeader, Icon, List, ListItem } from "../ui";
import { switchProfile, switchTarget } from "./switch";

/** In the desktop and phone apps paired by IP: once the domain is active, offer to connect by the domain instead. */
export function DomainSwitch({ domain, active }: { domain: string | null; active: boolean }) {
  const native = inTauri();
  const profile = useAsync(native ? "profile" : null, () => desktop.loadProfile());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const target = switchTarget(profile.data?.url, domain, active);
  if (!profile.data || !target) return null;
  const current = profile.data;
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      await switchProfile(current, target, { probe: desktop.probe, save: desktop.saveProfile });
      window.location.reload();
    } catch (failure) {
      setError(`The app could not reach ${target} with a trusted certificate yet. ${errorText(failure)}`);
      setBusy(false);
    }
  };
  return (
    <section className="settings__group" aria-labelledby="domain-switch-title">
      <GroupHeader label={<span id="domain-switch-title">This app</span>} />
      <List label="This app's server address">
        <ListItem
          leading={
            <span className="settings__module-icon" aria-hidden="true">
              <Icon name="link" size={15} />
            </span>
          }
          title={`Connect by ${domain ?? "the domain"}`}
          meta={
            <>
              This app reaches the server at <code>{current.url}</code> with a pinned certificate. Switch to <code>{target}</code> so it keeps working if the
              address changes. You stay signed in.
            </>
          }
          trailing={
            <Button size="sm" busy={busy} onClick={() => void go()}>
              Switch
            </Button>
          }
        />
      </List>
      {error ? (
        <p className="server__error server__error--row" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
