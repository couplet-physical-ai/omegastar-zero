import { type ChangeEvent, type FormEvent, useId, useState } from "react";

import { removeCertificate, removeGoogle, setCertificate, setGoogle } from "../api/server";
import { errorText } from "../setup/screens";
import { Button, CopyField, Dialog, Field, Input, Textarea, useToast } from "../ui";
import { looksLikeCertificate, looksLikeKey } from "./domain";

function ErrorLine({ text }: { text: string }) {
  return text ? (
    <p className="server__error" role="alert">
      {text}
    </p>
  ) : null;
}

/** A button that reads a PEM file into a field, since pasting a chain on a phone is awkward. */
function LoadFile({ label, field, onText }: { label: string; field: string; onText: (text: string) => void }) {
  const id = useId();
  const read = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void file.text().then(onText);
    event.target.value = "";
  };
  return (
    <>
      <input id={id} className="ui-visually-hidden" type="file" accept=".pem,.crt,.cer,.key,text/plain" onChange={read} />
      <label htmlFor={id} className="ui-btn ui-btn--ghost ui-btn--sm server__file">
        {label}
        <span className="ui-visually-hidden"> for the {field.toLowerCase()}</span>
      </label>
    </>
  );
}

export function CertificateDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [cert, setCert] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const certProblem = cert.trim() && !looksLikeCertificate(cert) ? "This does not look like a PEM certificate (-----BEGIN CERTIFICATE-----)." : "";
  const keyProblem = key.trim() && !looksLikeKey(key) ? "This does not look like a PEM private key (-----BEGIN PRIVATE KEY-----)." : "";
  const ready = looksLikeCertificate(cert) && looksLikeKey(key);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      await setCertificate(cert.trim(), key.trim());
      toast({ message: "Certificate installed", hint: "New connections use it now.", tone: "ok" });
      onSaved();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      wide
      title="Use your own certificate"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="certificate-form" busy={busy} disabled={!ready}>
            Use this certificate
          </Button>
        </>
      }
    >
      <form id="certificate-form" className="stack" onSubmit={submit}>
        <p className="settings__note">
          For a private network that Let's Encrypt cannot reach. Use a certificate your devices already trust, such as one from your company's
          certificate authority. The server switches to it without a restart.
        </p>
        <div className="server__pem-field">
        <LoadFile label="Load file" field="Certificate chain" onText={setCert} />
        <Field label="Certificate chain" error={certProblem || undefined}>
          {(id) => (
            <Textarea
              id={id}
              className="ui-input--mono server__pem"
              rows={6}
              spellCheck={false}
              placeholder="-----BEGIN CERTIFICATE-----"
              value={cert}
              onChange={(event) => setCert(event.target.value)}
            />
          )}
        </Field>
        </div>
        <div className="server__pem-field">
        <LoadFile label="Load file" field="Private key" onText={setKey} />
        <Field
          label="Private key"
          hint="Sent once over this connection and stored only on the server."
          error={keyProblem || undefined}
        >
          {(id) => (
            <Textarea
              id={id}
              className="ui-input--mono server__pem"
              rows={5}
              spellCheck={false}
              autoComplete="off"
              placeholder="-----BEGIN PRIVATE KEY-----"
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          )}
        </Field>
        </div>
        <ErrorLine text={error} />
      </form>
    </Dialog>
  );
}

export function RemoveCertificateDialog({ hasDomain, onClose, onRemoved }: { hasDomain: boolean; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await removeCertificate();
      toast({ message: "Your certificate was removed", tone: "ok" });
      onRemoved();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Remove your certificate?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void remove()}>
            Remove certificate
          </Button>
        </>
      }
    >
      <p className="settings__note">
        {hasDomain
          ? "The server goes back to a Let's Encrypt certificate for its domain."
          : "The server goes back to its own certificate. Browsers will warn again, and apps need the server's fingerprint."}
      </p>
      <ErrorLine text={error} />
    </Dialog>
  );
}

export function GoogleDialog({ redirect, replacing, onClose, onSaved }: { redirect: string; replacing: boolean; onClose: () => void; onSaved: () => void }) {
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await setGoogle(clientId.trim(), secret.trim());
      toast({ message: replacing ? "Google credentials replaced" : "Google sign-in is on", tone: "ok" });
      onSaved();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      wide
      title={replacing ? "Replace Google credentials" : "Turn on Google sign-in"}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="google-form" busy={busy} disabled={!clientId.trim() || !secret.trim()}>
            {replacing ? "Save credentials" : "Turn on Google sign-in"}
          </Button>
        </>
      }
    >
      <form id="google-form" className="stack" onSubmit={submit}>
        <ol className="server__steps">
          <li>In the Google Cloud console, create an OAuth client of type “Web application”.</li>
          <li>Add this authorized redirect URI to it:</li>
        </ol>
        <CopyField text={redirect} label="Redirect URI" />
        <ol className="server__steps" start={3}>
          <li>Paste the client ID and secret here.</li>
        </ol>
        <Field label="Client ID">
          {(id) => <Input id={id} mono autoFocus spellCheck={false} autoComplete="off" value={clientId} onChange={(event) => setClientId(event.target.value)} />}
        </Field>
        <Field label="Client secret" error={error || undefined}>
          {(id) => <Input id={id} mono type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}

export function RemoveGoogleDialog({ onClose, onRemoved }: { onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await removeGoogle();
      toast({ message: "Google sign-in is off", tone: "ok" });
      onRemoved();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Turn off Google sign-in?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void remove()}>
            Turn off
          </Button>
        </>
      }
    >
      <p className="settings__note">The Google button leaves the sign-in page. People who only ever signed in with Google will need a password or a passkey.</p>
      <ErrorLine text={error} />
    </Dialog>
  );
}
