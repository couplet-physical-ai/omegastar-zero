import { type ReactNode, useState } from "react";

import { api, ApiError } from "../api/client";
import { Button, CopyField, Form, FormField, formKey, Input, SecretField, Spinner, StatusDot, SubmitButton, TextField, useForm } from "../ui";
import {
  adminRules,
  adminServerCodes,
  type AdminValues,
  databaseRules,
  databaseServerCodes,
  type DatabaseValues,
  domainRules,
  domainServerCodes,
  type DomainValues,
  MIN_ADMIN_PASSWORD,
  ssoRules,
  ssoServerCodes,
  ssoServerFields,
  type SsoValues,
  withHint,
} from "./rules";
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

/** A step's submit stays busy once the server took it, until the server's progress moves the wizard on. */
function useSent() {
  const [sent, setSent] = useState(false);
  return { sent, done: () => setSent(true) };
}

export function DatabaseScreen() {
  const step = useSent();
  const form = useForm({
    // The connection string carries the database password, so it is a secret and this form keeps no draft.
    formKey: null,
    initial: { url: "" },
    rules: databaseRules,
    secret: ["url"],
    serverCodes: databaseServerCodes,
    onSubmit: async (values: DatabaseValues) => {
      try {
        await api.post("/api/setup/database", { url: values.url.trim() });
      } catch (failure) {
        throw withHint(failure);
      }
    },
    onSuccess: step.done,
  });
  return (
    <>
      <ScreenHead step="Database" title="Connect PostgreSQL">
        <p>
          Everything the server keeps lives in one PostgreSQL database you own, in the schemas <code>omz</code>, <code>keycloak</code>,{" "}
          <code>vault</code> and <code>zulip</code>. The user in the connection string needs to own the database.
        </p>
      </ScreenHead>
      <Form form={form} aria-label="Database">
        <FormField name="url" label="Connection string" hint="PostgreSQL 14 or newer, reachable from the server." secret>
          {(field) => (
            <Input
              id={field.id}
              name={field.name}
              mono
              autoFocus
              spellCheck={false}
              autoComplete="off"
              placeholder="postgres://user:password@db.example.com:5432/work"
              value={String(field.value ?? "")}
              onChange={(event) => field.onChange(event.target.value)}
              onBlur={field.onBlur}
              aria-invalid={field.error ? true : undefined}
              aria-describedby={field.describedBy}
            />
          )}
        </FormField>
        <div className="wizard__actions">
          <SubmitButton busy={step.sent}>Connect</SubmitButton>
        </div>
      </Form>
    </>
  );
}

export function DomainScreen({ onChosen }: { onChosen: (domain: string | null) => void }) {
  const step = useSent();
  const [skipping, setSkipping] = useState(false);
  const form = useForm({
    formKey: formKey("setup", "domain"),
    initial: { domain: "" },
    rules: domainRules,
    serverCodes: domainServerCodes,
    onSubmit: async (values: DomainValues) => {
      const chosen = values.domain.trim().toLowerCase();
      try {
        await api.post("/api/setup/domain", { domain: chosen });
      } catch (failure) {
        throw withHint(failure);
      }
      return chosen;
    },
    onSuccess: (chosen) => {
      step.done();
      onChosen(chosen);
    },
  });
  const skip = async () => {
    setSkipping(true);
    try {
      await api.post("/api/setup/domain", { domain: null });
      form.discard();
      step.done();
      onChosen(null);
    } catch (failure) {
      form.fail(failure);
      setSkipping(false);
    }
  };
  return (
    <>
      <ScreenHead step="Domain" title="Give the server a domain">
        <p>
          Optional. With a domain, the server gets a certificate from Let's Encrypt and people can open it in any browser without a
          warning. Google sign-in needs one. Point the domain's DNS A record at the server first.
        </p>
      </ScreenHead>
      <Form form={form} aria-label="Domain">
        <TextField name="domain" label="Domain" autoFocus autoComplete="off" placeholder="work.example.com" />
        <div className="wizard__actions">
          <Button onClick={() => void skip()} busy={skipping} disabled={form.submitting || step.sent}>
            Skip, use the address
          </Button>
          <SubmitButton busy={step.sent && !skipping} disabled={skipping}>
            Use this domain
          </SubmitButton>
        </div>
      </Form>
    </>
  );
}

export function SsoScreen({ domain }: { domain: string | null }) {
  const step = useSent();
  const [later, setLater] = useState(false);
  const form = useForm({
    formKey: formKey("setup", "sso"),
    initial: { clientId: "", clientSecret: "" },
    rules: ssoRules,
    serverFields: ssoServerFields,
    serverCodes: ssoServerCodes,
    onSubmit: (values: SsoValues) => api.post("/api/setup/sso", { google: { client_id: values.clientId.trim(), client_secret: values.clientSecret.trim() } }),
    onSuccess: step.done,
  });
  const skip = async () => {
    setLater(true);
    try {
      await api.post("/api/setup/sso", { google: null });
      form.discard();
    } catch (failure) {
      form.fail(failure);
      setLater(false);
    }
  };
  const redirect = `https://${domain ?? "your-domain"}/kc/realms/omz/broker/google/endpoint`;
  return (
    <>
      <ScreenHead step="Sign-in" title="Google sign-in">
        <p>
          Create an OAuth client of type “Web application” in the Google Cloud console and add this authorized redirect URI. You
          can also do this later in Settings.
        </p>
      </ScreenHead>
      <Form form={form} aria-label="Google sign-in">
        <div className="stack">
          <CopyField text={redirect} label="Redirect URI" />
          <TextField name="clientId" label="Client ID" mono autoComplete="off" />
          <SecretField name="clientSecret" label="Client secret" autoComplete="off" />
        </div>
        <div className="wizard__actions">
          <Button onClick={() => void skip()} busy={later} disabled={form.submitting || step.sent}>
            Later
          </Button>
          <SubmitButton busy={step.sent} disabled={later}>
            Turn on Google sign-in
          </SubmitButton>
        </div>
      </Form>
    </>
  );
}

export interface AdminCreated {
  api_key: string;
  session: string;
}

export function AdminScreen({ onCreated }: { onCreated: (created: AdminCreated) => Promise<void> }) {
  const form = useForm({
    formKey: formKey("setup", "admin"),
    initial: { name: "", email: "", password: "" },
    rules: adminRules,
    secret: ["password"],
    serverCodes: adminServerCodes,
    onSubmit: async (values: AdminValues) => {
      const created = await api.post<AdminCreated>("/api/setup/admin", { name: values.name.trim(), email: values.email.trim(), password: values.password });
      await onCreated(created);
    },
  });
  return (
    <>
      <ScreenHead step="Admin" title="Create the first admin">
        <p>This account can do everything: invite people, turn modules on and off, and manage the server.</p>
      </ScreenHead>
      <Form form={form} aria-label="First admin">
        <div className="stack">
          <TextField name="name" label="Name" autoFocus autoComplete="name" />
          <TextField name="email" label="Email" type="email" autoComplete="email" />
          <SecretField name="password" label="Password" hint={`At least ${MIN_ADMIN_PASSWORD} characters.`} />
        </div>
        <div className="wizard__actions">
          <SubmitButton>Create admin</SubmitButton>
        </div>
      </Form>
    </>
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
