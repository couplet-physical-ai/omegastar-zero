import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError, setSetupToken } from "../api/client";
import { desktop, type Profile } from "../host";
import { Logo, MarkBackdrop } from "../shell/Logo";
import { Button, Form, FormField, formKey, Icon, Input, StatusDot, SubmitButton, Textarea, useForm } from "../ui";
import { decodePairingCode, fingerprintFrom, serverAddress, serverUrl, setupTokenFrom } from "./pairing";
import { ProgressPanel } from "./ProgressPanel";
import { connectRules, type ConnectValues, pairRules, type PairValues } from "./rules";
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
import { asSetupState, type Screen, screenFor, type SetupState, stalledOn } from "./state";

export type WizardHost = { kind: "web" } | { kind: "desktop"; profile: Profile | null };

const WEB_TOKEN_KEY = "omz.setup_token";

/** The setup token this browser tab already paired with, if any. */
export function webSetupToken(): string | null {
  return sessionStorage.getItem(WEB_TOKEN_KEY);
}

/** Keeps the setup token for this tab, so the browser wizard at `/` starts already paired. */
export function rememberWebSetupToken(token: string): void {
  sessionStorage.setItem(WEB_TOKEN_KEY, token);
}

interface Attempt {
  url: string;
  status: "trying" | "ok" | "failed";
  detail?: string;
}

const WRONG_CODE = "wrong_pairing_code";

function PairScreen({ host, onPaired, onBack, notice }: { host: WizardHost; onPaired: (profile: Profile | null) => void; onBack?: () => void; notice: string }) {
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const pairDesktop = async (code: string) => {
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
  const pairWeb = async (code: string) => {
    const token = setupTokenFrom(code);
    setSetupToken(token);
    try {
      await api.get("/api/setup/state");
    } catch (failure) {
      setSetupToken(null);
      if (failure instanceof ApiError && failure.status === 401) {
        throw new ApiError(401, WRONG_CODE, "That code does not belong to this server. Copy it again from the install screen.");
      }
      throw failure;
    }
    sessionStorage.setItem(WEB_TOKEN_KEY, token);
    return null;
  };
  const form = useForm({
    // The code carries the setup token, so it is a secret and this form keeps no draft.
    formKey: null,
    initial: { code: "" },
    rules: pairRules(host.kind === "desktop"),
    secret: ["code"],
    serverCodes: { [WRONG_CODE]: "code" },
    onSubmit: (values: PairValues) => (host.kind === "desktop" ? pairDesktop(values.code) : pairWeb(values.code)),
    onSuccess: (profile) => onPaired(profile),
  });
  const noticed = useRef(false);
  useEffect(() => {
    if (!notice || noticed.current) return;
    noticed.current = true;
    form.setError("code", notice);
  });
  return (
    <>
      <ScreenHead step={host.kind === "desktop" ? "Step 2" : "Setup"} title="Paste the pairing code">
        <p>
          The installer prints it when the server is up, and the server's install page shows it too. It starts with <code>OMZ1-</code>.
        </p>
      </ScreenHead>
      <Form form={form} aria-label="Pairing code">
        <FormField name="code" label="Pairing code" secret>
          {(field) => (
            <Textarea
              id={field.id}
              name={field.name}
              className="ui-input--mono"
              rows={4}
              autoFocus
              spellCheck={false}
              placeholder="OMZ1-…"
              value={String(field.value ?? "")}
              onChange={(event) => field.onChange(event.target.value)}
              onBlur={field.onBlur}
              aria-invalid={field.error ? true : undefined}
              aria-describedby={field.describedBy}
            />
          )}
        </FormField>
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
            <Button variant="ghost" icon="arrowLeft" onClick={onBack} disabled={form.submitting}>
              Back
            </Button>
          ) : null}
          <SubmitButton>Connect</SubmitButton>
        </div>
      </Form>
    </>
  );
}

/** Signs in to a server that finished setup: its address and certificate fingerprint instead of a pairing code. */
function ConnectScreen({ onConnected, onBack }: { onConnected: () => void; onBack: () => void }) {
  const form = useForm({
    formKey: formKey("setup", "connect"),
    initial: { address: "", fingerprint: "" },
    rules: connectRules,
    onSubmit: async (values: ConnectValues) => {
      const url = serverAddress(values.address);
      const pin = fingerprintFrom(values.fingerprint);
      const health = await desktop.probe(url, pin);
      if (health.mode === "setup") throw new Error("This server is still being set up. Pair with the code the installer printed.");
      await desktop.saveProfile({ url, fingerprint: pin || null, setup_token: null, api_key: null, session: null });
    },
    onSuccess: onConnected,
  });
  const plain = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false } as const;
  return (
    <>
      <ScreenHead title="Connect to a running server">
        <p>
          Use the address your admin gave you. A server without its own domain also needs its certificate fingerprint: ask your admin
          for it, or copy it from the profile of a computer that already connects (<code>omzero profile show</code>).
        </p>
      </ScreenHead>
      <Form form={form} aria-label="Server">
        <div className="stack">
          <FormField name="address" label="Server address">
            {(field) => (
              <Input
                id={field.id}
                name={field.name}
                mono
                autoFocus
                {...plain}
                inputMode="url"
                placeholder="https://203.0.113.7:7443"
                value={String(field.value ?? "")}
                onChange={(event) => field.onChange(event.target.value)}
                onBlur={field.onBlur}
                aria-invalid={field.error ? true : undefined}
                aria-describedby={field.describedBy}
              />
            )}
          </FormField>
          <FormField name="fingerprint" label="Certificate fingerprint" hint="Leave empty when the server has a domain with a public certificate.">
            {(field) => (
              <Input
                id={field.id}
                name={field.name}
                mono
                {...plain}
                placeholder="SHA-256, 64 hex digits"
                value={String(field.value ?? "")}
                onChange={(event) => field.onChange(event.target.value)}
                onBlur={field.onBlur}
                aria-invalid={field.error ? true : undefined}
                aria-describedby={field.describedBy}
              />
            )}
          </FormField>
        </div>
        <div className="wizard__actions">
          <Button variant="ghost" icon="arrowLeft" onClick={onBack} disabled={form.submitting}>
            Back
          </Button>
          <SubmitButton>Connect</SubmitButton>
        </div>
      </Form>
    </>
  );
}

const RAIL: ReadonlyArray<{ id: Screen; label: string }> = [
  { id: "deploy", label: "Deploy" },
  { id: "pair", label: "Pair" },
  { id: "database", label: "Database" },
  { id: "domain", label: "Domain" },
  { id: "sso", label: "Sign-in" },
  { id: "admin", label: "Admin" },
];

/** Where setup stands: the steps passed, the one on screen and the ones still ahead. */
function StepRail({ desktopHost, at }: { desktopHost: boolean; at: number }) {
  const steps = RAIL.filter((step) => desktopHost || step.id !== "deploy");
  const offset = desktopHost ? 0 : 1;
  return (
    <ol className="rail" aria-label="Setup steps">
      {steps.map((step, index) => {
        const position = index + offset;
        const state = position < at ? "done" : position === at ? "current" : "ahead";
        return (
          <li key={step.id} className={`rail__step rail__step--${state}`} aria-current={state === "current" ? "step" : undefined}>
            <span className="rail__mark" aria-hidden="true">
              {state === "done" ? <Icon name="check" size={10} /> : null}
            </span>
            <span>{step.label}</span>
          </li>
        );
      })}
    </ol>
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
  const [start, setStart] = useState<"deploy" | "pair" | "connect">(host.kind === "desktop" ? "deploy" : "pair");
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
  const railAt = RAIL.findIndex((step) => step.id === screen);
  const [reached, setReached] = useState(0);
  if (railAt > reached) setReached(railAt);
  const at = screen === "done" ? RAIL.length : screen === "working" ? Math.max(reached + 1, 2) : railAt;
  return (
    <div className="wizard moment">
      <MarkBackdrop />
      <div className="wizard__brand">
        <Logo size={26} />
        <span>Omegastar Zero</span>
      </div>
      <div className={paired ? "wizard__body wizard__body--split" : "wizard__body"}>
        <main className="wizard__main">
          {screen === "connect" ? null : <StepRail desktopHost={host.kind === "desktop"} at={at} />}
          {screen === "deploy" ? <DeployScreen onNext={() => setStart("pair")} onConnect={host.kind === "desktop" ? () => setStart("connect") : undefined} /> : null}
          {screen === "connect" ? <ConnectScreen onConnected={onFinished} onBack={() => setStart("deploy")} /> : null}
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
