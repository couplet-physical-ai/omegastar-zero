import { type FormEvent, useCallback, useEffect, useState } from "react";

import { api, ApiError, setSetupToken } from "../api/client";
import { desktop, type Profile } from "../host";
import { Logo } from "../shell/Logo";
import { Button, Field, StatusDot, Textarea } from "../ui";
import { decodePairingCode, serverUrl, setupTokenFrom } from "./pairing";
import { ProgressPanel } from "./ProgressPanel";
import {
  AdminScreen,
  type AdminCreated,
  DatabaseScreen,
  DeployScreen,
  DomainScreen,
  DoneScreen,
  errorText,
  ScreenHead,
  SsoScreen,
  WorkingScreen,
} from "./screens";
import { asSetupState, screenFor, type SetupState, stalledOn } from "./state";

export type WizardHost = { kind: "web" } | { kind: "desktop"; profile: Profile | null };

const WEB_TOKEN_KEY = "omz.setup_token";

/** The setup token this browser tab already paired with, if any. */
export function webSetupToken(): string | null {
  return sessionStorage.getItem(WEB_TOKEN_KEY);
}

interface Attempt {
  url: string;
  status: "trying" | "ok" | "failed";
  detail?: string;
}

function PairScreen({ host, onPaired, onBack, notice }: { host: WizardHost; onPaired: (profile: Profile | null) => void; onBack?: () => void; notice: string }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const pairDesktop = async () => {
    const pairing = decodePairingCode(code);
    const urls = pairing.hosts.map((address) => serverUrl(address, pairing.port));
    setAttempts(urls.map((url) => ({ url, status: "trying" })));
    let lastFailure: unknown;
    for (const [index, url] of urls.entries()) {
      try {
        await desktop.probe(url, pairing.fingerprint);
        setAttempts((all) => all.map((attempt, at) => (at === index ? { ...attempt, status: "ok" } : attempt)));
        const profile: Profile = { url, fingerprint: pairing.fingerprint, setup_token: pairing.token, api_key: null, session: null };
        await desktop.saveProfile(profile);
        setSetupToken(pairing.token);
        return profile;
      } catch (failure) {
        lastFailure = failure;
        setAttempts((all) => all.map((attempt, at) => (at === index ? { ...attempt, status: "failed", detail: errorText(failure) } : attempt)));
      }
    }
    throw new Error("None of the server's addresses answered with the certificate in the code. Check that port 7443 is open.", {
      cause: lastFailure,
    });
  };
  const pairWeb = async () => {
    const token = setupTokenFrom(code);
    setSetupToken(token);
    try {
      await api.get("/api/setup/state");
    } catch (failure) {
      setSetupToken(null);
      if (failure instanceof ApiError && failure.status === 401) throw new Error("That code does not belong to this server. Copy it again from the install screen.", { cause: failure });
      throw failure;
    }
    sessionStorage.setItem(WEB_TOKEN_KEY, token);
    return null;
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      onPaired(host.kind === "desktop" ? await pairDesktop() : await pairWeb());
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit}>
      <ScreenHead step={host.kind === "desktop" ? "Step 2" : "Setup"} title="Paste the pairing code">
        <p>
          The installer prints it when the server is up, and the server's install page shows it too. It starts with <code>OMZ1-</code>.
        </p>
      </ScreenHead>
      <Field label="Pairing code" error={error || undefined}>
        {(id) => (
          <Textarea
            id={id}
            className="ui-input--mono"
            rows={4}
            autoFocus
            spellCheck={false}
            placeholder="OMZ1-…"
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        )}
      </Field>
      {attempts.length > 0 ? (
        <ul className="attempts" aria-label="Addresses tried">
          {attempts.map((attempt) => (
            <li key={attempt.url}>
              <code>{attempt.url}</code>
              <StatusDot
                tone={attempt.status === "ok" ? "ok" : attempt.status === "failed" ? "error" : "info"}
                label={attempt.status === "ok" ? "Connected" : attempt.status === "failed" ? "No answer" : "Trying"}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="wizard__actions">
        {onBack ? (
          <Button variant="ghost" icon="arrowLeft" onClick={onBack} disabled={busy}>
            Back
          </Button>
        ) : null}
        <Button variant="primary" type="submit" busy={busy} disabled={!code.trim()}>
          Connect
        </Button>
      </div>
    </form>
  );
}

function useSetupEvents(active: boolean, onUnauthorized: () => void): SetupState | null {
  const [state, setState] = useState<SetupState | null>(null);
  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    api.get<unknown>("/api/setup/state").then(
      (data) => {
        const parsed = asSetupState(data);
        if (live && parsed) setState(parsed);
      },
      (failure: unknown) => {
        if (live && failure instanceof ApiError && failure.status === 401) onUnauthorized();
      },
    );
    const stop = api.events("/api/setup/events", (data) => {
      const parsed = asSetupState(data);
      if (live && parsed) setState(parsed);
    });
    return () => {
      live = false;
      stop();
    };
  }, [active, onUnauthorized]);
  return state;
}

export function Wizard({ host, onFinished }: { host: WizardHost; onFinished: () => void }) {
  const initialProfile = host.kind === "desktop" ? host.profile : null;
  const [profile, setProfile] = useState<Profile | null>(initialProfile);
  const [paired, setPaired] = useState(() =>
    host.kind === "desktop" ? Boolean(initialProfile?.setup_token) : Boolean(webSetupToken()),
  );
  const [start, setStart] = useState<"deploy" | "pair">(host.kind === "desktop" ? "deploy" : "pair");
  const [notice, setNotice] = useState("");
  const [created, setCreated] = useState<AdminCreated | null>(null);
  const [domain, setDomain] = useState<string | null>(null);
  const unpair = useCallback(() => {
    setSetupToken(null);
    sessionStorage.removeItem(WEB_TOKEN_KEY);
    setPaired(false);
    setStart("pair");
    setNotice("The server no longer accepts this pairing code. Paste the current one.");
  }, []);
  const state = useSetupEvents(paired && !created, unpair);
  const onCreated = async (result: AdminCreated) => {
    if (host.kind === "desktop" && profile) {
      const next = { ...profile, api_key: result.api_key, session: result.session, setup_token: null };
      await desktop.saveProfile(next);
      setProfile(next);
    }
    sessionStorage.removeItem(WEB_TOKEN_KEY);
    setSetupToken(null);
    setCreated(result);
  };
  const screen = created ? "done" : paired ? (state ? screenFor(state) : "working") : start;
  return (
    <div className="wizard">
      <div className="wizard__brand">
        <Logo />
        <span>Omegastar Zero</span>
      </div>
      <div className={paired ? "wizard__body wizard__body--split" : "wizard__body"}>
        <main className="wizard__main">
          {screen === "deploy" ? <DeployScreen onNext={() => setStart("pair")} /> : null}
          {screen === "pair" ? (
            <PairScreen
              host={host}
              notice={notice}
              onBack={host.kind === "desktop" ? () => setStart("deploy") : undefined}
              onPaired={(next) => {
                if (next) setProfile(next);
                setNotice("");
                setPaired(true);
              }}
            />
          ) : null}
          {screen === "database" ? <DatabaseScreen /> : null}
          {screen === "domain" ? <DomainScreen onChosen={setDomain} /> : null}
          {screen === "sso" ? <SsoScreen domain={domain} /> : null}
          {screen === "admin" ? <AdminScreen onCreated={onCreated} /> : null}
          {screen === "working" ? <WorkingScreen stalled={state ? stalledOn(state.steps) : null} /> : null}
          {screen === "done" ? (
            created ? (
              <DoneScreen apiKey={host.kind === "web" ? created.api_key : null} onOpen={onFinished} />
            ) : (
              <>
                <ScreenHead title="Setup is complete">
                  <p>Sign in with the admin account.</p>
                </ScreenHead>
                <Button variant="primary" onClick={onFinished}>
                  Sign in
                </Button>
              </>
            )
          ) : null}
        </main>
        {paired ? <ProgressPanel state={state} finished={created !== null} /> : null}
      </div>
    </div>
  );
}
