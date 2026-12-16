import { useEffect, useState } from "react";

import { api, setSetupToken } from "../api/client";
import type { Health } from "../host";
import { ProgressPanel } from "../setup/ProgressPanel";
import { ScreenHead } from "../setup/screens";
import { rememberWebSetupToken } from "../setup/Wizard";
import { asSetupState, type SetupState, stalledOn } from "../setup/state";
import { Logo, MarkBackdrop } from "../shell/Logo";
import { Button, CopyButton, StatusDot } from "../ui";
import "./install.css";

/** The setup token from a `#t=<token>` fragment, which no request carries. */
export function tokenFromHash(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("t");
  return token?.trim() || null;
}

/** The pairing code in a progress object, present when the request carried the setup token. */
export function pairingCodeOf(data: unknown): string | null {
  const code = (data as { pairing_code?: unknown } | null)?.pairing_code;
  return typeof code === "string" && code.startsWith("OMZ1-") ? code : null;
}

function useProgress(): { state: SetupState | null; code: string | null; ready: boolean } {
  const [state, setState] = useState<SetupState | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    const take = (data: unknown) => {
      if (!live) return;
      const parsed = asSetupState(data);
      if (parsed) setState(parsed);
      const found = pairingCodeOf(data);
      if (found) setCode(found);
    };
    api.get<Health>("/healthz").then(
      (health) => live && setReady(health.mode === "ready"),
      () => undefined,
    );
    api.get<unknown>("/api/setup/state").then(take, () => undefined);
    const stop = api.events("/api/setup/events", take);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return { state, code, ready };
}

/** Finishes setup in this browser: the wizard at `/` picks up the token from the link, so no pasting is needed. */
export function continueHere(token: string | null, go: (path: string) => void = (path) => window.location.assign(path)): void {
  if (token) rememberWebSetupToken(token);
  go("/");
}

/** `/install`: the server's setup progress and, with the link's token, the pairing code. */
export function InstallPage() {
  const [token] = useState(() => {
    const found = tokenFromHash(window.location.hash);
    if (found) setSetupToken(found);
    return found;
  });
  const { state, code, ready } = useProgress();
  const finished = ready || Boolean(state?.done);
  const stalled = state ? stalledOn(state.steps) : null;
  return (
    <div className="wizard moment">
      <MarkBackdrop />
      <div className="wizard__brand">
        <Logo size={26} />
        <span>Omegastar Zero</span>
      </div>
      <div className="wizard__body wizard__body--split">
        <main className="wizard__main">
          {finished ? (
            <>
              <ScreenHead title="Setup is complete">
                <p>Sign in with the admin account you created.</p>
              </ScreenHead>
              <Button variant="primary" onClick={() => window.location.assign("/")}>
                Sign in
              </Button>
            </>
          ) : (
            <>
              <ScreenHead title="Installing the server">
                <p>This page follows the server's setup as it happens.</p>
              </ScreenHead>
              {code ? (
                <section className="install__pair" aria-label="Pairing code">
                  <div className="install__pair-head">
                    <h2 className="install__pair-title">Pairing code</h2>
                    <CopyButton text={code} />
                  </div>
                  <code className="install__code">{code}</code>
                  <p className="install__hint">Paste this code into the Omegastar Zero app, or finish setup in this browser.</p>
                </section>
              ) : (
                <p className="install__hint">
                  {token ? "Waiting for the server…" : "Open the link that omzero install printed to see the pairing code here."}
                </p>
              )}
              {state?.needs ? (
                <p className="install__status">
                  <StatusDot tone="warn" label="Waiting for you" /> Continue here, or in the app with the pairing code.
                </p>
              ) : null}
              {!stalled ? (
                <div className="install__actions">
                  <Button variant="primary" icon="arrowRight" onClick={() => continueHere(token)}>
                    Continue here
                  </Button>
                </div>
              ) : null}
              {stalled ? (
                <p className="install__status">
                  <StatusDot tone="error" label="Stopped" /> {stalled.label} failed. Run <code>omzero install</code> on the server again to retry.
                </p>
              ) : null}
            </>
          )}
        </main>
        <ProgressPanel state={state} finished={finished} />
      </div>
    </div>
  );
}
