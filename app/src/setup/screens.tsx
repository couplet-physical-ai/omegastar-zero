import { type FormEvent, type ReactNode, useState } from "react";

import { api, ApiError } from "../api/client";
import { Button, CopyField, Field, Input, Spinner, StatusDot } from "../ui";
import type { SetupStep } from "./state";

export const INSTALL_COMMAND =
  "sudo npx -y https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz install";

export function ScreenHead({ step, title, children }: { step?: string; title: string; children?: ReactNode }) {
  return (
    <header className="wizard__head">
      {step ? <p className="wizard__step">{step}</p> : null}
      <h1 className="wizard__title">{title}</h1>
      {children ? <div className="wizard__lead">{children}</div> : null}
    </header>
  );
}

export const errorText = (failure: unknown): string => {
  if (failure instanceof ApiError) return failure.hint ? `${failure.message}. ${failure.hint}` : failure.message;
  return failure instanceof Error ? failure.message : String(failure);
};

/** A form that posts to the server, shows its error inline and stays busy until the server moves on. */
function useSubmit(send: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await send();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function DeployScreen({ onNext, onConnect }: { onNext: () => void; onConnect?: () => void }) {
  return (
    <>
      <ScreenHead step="Step 1" title="Deploy the server">
        <p>
          You need a Linux VM you can reach over SSH: Ubuntu 24.04 on x86_64, 8 GB of memory, 20 GB of disk and port 7443 open.
          Connect to it:
        </p>
      </ScreenHead>
      <div className="stack">
        <CopyField text="ssh you@your-vm" label="SSH command" />
        <p className="wizard__text">Then run the installer as root. It sets up the server and prints a pairing code when it is ready.</p>
        <CopyField text={INSTALL_COMMAND} label="Install command" />
      </div>
      <div className="wizard__actions">
        {onConnect ? (
          <Button variant="ghost" onClick={onConnect}>
            Connect to a running server
          </Button>
        ) : null}
        <Button variant="primary" icon="arrowRight" onClick={onNext}>
          I have a pairing code
        </Button>
      </div>
    </>
  );
}

export function DatabaseScreen() {
  const [url, setUrl] = useState("");
  const { busy, error, submit } = useSubmit(() => api.post("/api/setup/database", { url: url.trim() }));
  return (
    <form onSubmit={submit}>
      <ScreenHead step="Database" title="Connect PostgreSQL">
        <p>
          Everything the server keeps lives in one PostgreSQL database you own, in the schemas <code>omz</code>, <code>keycloak</code>,{" "}
          <code>vault</code> and <code>zulip</code>. The user in the connection string needs to own the database.
        </p>
      </ScreenHead>
      <Field label="Connection string" error={error || undefined} hint="PostgreSQL 14 or newer, reachable from the server.">
        {(id) => (
          <Input
            id={id}
            mono
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder="postgres://user:password@db.example.com:5432/work"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        )}
      </Field>
      <div className="wizard__actions">
        <Button variant="primary" type="submit" busy={busy} disabled={!/^postgres(ql)?:\/\//.test(url.trim())}>
          Connect
        </Button>
      </div>
    </form>
  );
}

export function DomainScreen({ onChosen }: { onChosen: (domain: string | null) => void }) {
  const [domain, setDomain] = useState("");
  const save = useSubmit(async () => {
    const chosen = domain.trim().toLowerCase();
    await api.post("/api/setup/domain", { domain: chosen });
    onChosen(chosen);
  });
  const skip = useSubmit(async () => {
    await api.post("/api/setup/domain", { domain: null });
    onChosen(null);
  });
  const error = save.error || skip.error;
  return (
    <form onSubmit={save.submit}>
      <ScreenHead step="Domain" title="Give the server a domain">
        <p>
          Optional. With a domain, the server gets a certificate from Let's Encrypt and people can open it in any browser without a
          warning. Google sign-in needs one. Point the domain's DNS A record at the server first.
        </p>
      </ScreenHead>
      <Field label="Domain" error={error || undefined}>
        {(id) => (
          <Input
            id={id}
            autoFocus
            spellCheck={false}
            placeholder="work.example.com"
            value={domain}
            onChange={(event) => setDomain(event.target.value)}
          />
        )}
      </Field>
      <div className="wizard__actions">
        <Button onClick={() => void skip.submit()} busy={skip.busy} disabled={save.busy}>
          Skip, use the address
        </Button>
        <Button variant="primary" type="submit" busy={save.busy} disabled={skip.busy || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain.trim())}>
          Use this domain
        </Button>
      </div>
    </form>
  );
}

export function SsoScreen({ domain }: { domain: string | null }) {
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const save = useSubmit(() => api.post("/api/setup/sso", { google: { client_id: clientId.trim(), client_secret: secret.trim() } }));
  const later = useSubmit(() => api.post("/api/setup/sso", { google: null }));
  const error = save.error || later.error;
  const redirect = `https://${domain ?? "your-domain"}/kc/realms/omz/broker/google/endpoint`;
  return (
    <form onSubmit={save.submit}>
      <ScreenHead step="Sign-in" title="Google sign-in">
        <p>
          Create an OAuth client of type “Web application” in the Google Cloud console and add this authorized redirect URI. You
          can also do this later in Settings.
        </p>
      </ScreenHead>
      <div className="stack">
        <CopyField text={redirect} label="Redirect URI" />
        <Field label="Client ID">
          {(id) => <Input id={id} mono spellCheck={false} value={clientId} onChange={(event) => setClientId(event.target.value)} />}
        </Field>
        <Field label="Client secret" error={error || undefined}>
          {(id) => <Input id={id} mono type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />}
        </Field>
      </div>
      <div className="wizard__actions">
        <Button onClick={() => void later.submit()} busy={later.busy} disabled={save.busy}>
          Later
        </Button>
        <Button variant="primary" type="submit" busy={save.busy} disabled={later.busy || !clientId.trim() || !secret.trim()}>
          Turn on Google sign-in
        </Button>
      </div>
    </form>
  );
}

export interface AdminCreated {
  api_key: string;
  session: string;
}

export function AdminScreen({ onCreated }: { onCreated: (created: AdminCreated) => Promise<void> }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, submit } = useSubmit(async () => {
    const created = await api.post<AdminCreated>("/api/setup/admin", { name: name.trim(), email: email.trim(), password });
    await onCreated(created);
  });
  const short = password.length > 0 && password.length < 8;
  return (
    <form onSubmit={submit}>
      <ScreenHead step="Admin" title="Create the first admin">
        <p>This account can do everything: invite people, turn modules on and off, and manage the server.</p>
      </ScreenHead>
      <div className="stack">
        <Field label="Name">
          {(id) => <Input id={id} autoFocus autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} />}
        </Field>
        <Field label="Email">
          {(id) => <Input id={id} type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} />}
        </Field>
        <Field
          label="Password"
          hint="At least 8 characters."
          error={error || (short ? "Use at least 8 characters." : undefined)}
        >
          {(id) => (
            <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
          )}
        </Field>
      </div>
      <div className="wizard__actions">
        <Button
          variant="primary"
          type="submit"
          busy={busy}
          disabled={!name.trim() || !/^[^\s@]+@[^\s@]+$/.test(email.trim()) || password.length < 8}
        >
          Create admin
        </Button>
      </div>
    </form>
  );
}

export function WorkingScreen({ stalled }: { stalled: SetupStep | null }) {
  if (stalled) {
    return (
      <>
        <ScreenHead step="Installing" title="Setup stopped">
          <p>{`"${stalled.label}" failed, and the next steps wait for it. Fix the cause, then retry the step.`}</p>
        </ScreenHead>
        <div className="wizard__waiting">
          <StatusDot tone="error" label="Stopped" />
          {stalled.detail ? <span className="muted">{stalled.detail}</span> : null}
        </div>
      </>
    );
  }
  return (
    <>
      <ScreenHead step="Installing" title="The server is setting up">
        <p>It is downloading and starting the bundled services. This page moves on by itself when it needs you.</p>
      </ScreenHead>
      <div className="wizard__waiting">
        <Spinner />
        <span className="muted">Working</span>
      </div>
    </>
  );
}

export function DoneScreen({ apiKey, onOpen }: { apiKey: string | null; onOpen: () => void }) {
  return (
    <>
      <ScreenHead step="Done" title="Your workspace is ready">
        {apiKey ? (
          <p>This is your personal API key for the CLI and agents. Copy it now: it is not shown again, and you can make more under Settings.</p>
        ) : (
          <p>Your API key is saved in your profile, where the CLI finds it too. Make more under Settings, My API keys.</p>
        )}
      </ScreenHead>
      {apiKey ? <CopyField text={apiKey} label="API key" /> : null}
      <div className="wizard__actions">
        <Button variant="primary" icon="arrowRight" onClick={onOpen}>
          Open Omegastar Zero
        </Button>
      </div>
    </>
  );
}
