import { type ChangeEvent, useId, useState } from "react";

import { removeCertificate, removeGoogle, setCertificate, setGoogle } from "../api/server";
import { errorText } from "../setup/screens";
import { Button, CopyField, Dialog, type FieldBinding, FormDialog, FormField, formKey, Input, SecretField, Textarea, useForm, useToast } from "../ui";
import {
  certificateRules,
  certificateServerCodes,
  certificateServerFields,
  type CertificateValues,
  googleRules,
  googleServerCodes,
  googleServerFields,
  type GoogleValues,
} from "./rules";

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

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function pem(field: FieldBinding, rows: number, placeholder: string) {
  return (
    <Textarea
      id={field.id}
      name={field.name}
      className="ui-input--mono server__pem"
      rows={rows}
      spellCheck={false}
      autoComplete="off"
      placeholder={placeholder}
      value={text(field.value)}
      onChange={(event) => field.onChange(event.target.value)}
      onBlur={field.onBlur}
      aria-invalid={field.error ? true : undefined}
      aria-describedby={field.describedBy}
      aria-required
    />
  );
}

export function CertificateDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: formKey("settings", "certificate"),
    initial: { cert: "", privateKey: "" },
    rules: certificateRules,
    secret: ["privateKey"],
    serverFields: certificateServerFields,
    serverCodes: certificateServerCodes,
    onSubmit: (values: CertificateValues) => setCertificate(values.cert.trim(), values.privateKey.trim()),
    onSuccess: () => {
      toast({ message: "Certificate installed", hint: "New connections use it now.", tone: "ok" });
      onSaved();
    },
  });
  return (
    <FormDialog form={form} wide title="Use your own certificate" submit="Use this certificate" onClose={onClose} className="stack">
      <p className="settings__note">
        For a private network that Let's Encrypt cannot reach. Use a certificate your devices already trust, such as one from your company's
        certificate authority. The server switches to it without a restart.
      </p>
      <div className="server__pem-field">
        <LoadFile label="Load file" field="Certificate chain" onText={(value) => form.set("cert", value)} />
        <FormField name="cert" label="Certificate chain">
          {(field) => pem(field, 6, "-----BEGIN CERTIFICATE-----")}
        </FormField>
      </div>
      <div className="server__pem-field">
        <LoadFile label="Load file" field="Private key" onText={(value) => form.set("privateKey", value)} />
        <FormField name="privateKey" label="Private key" hint="Sent once over this connection and stored only on the server." secret>
          {(field) => pem(field, 5, "-----BEGIN PRIVATE KEY-----")}
        </FormField>
      </div>
    </FormDialog>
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
  const toast = useToast();
  const form = useForm({
    formKey: formKey("settings", "google"),
    initial: { clientId: "", clientSecret: "" },
    rules: googleRules,
    secret: ["clientSecret"],
    serverFields: googleServerFields,
    serverCodes: googleServerCodes,
    onSubmit: (values: GoogleValues) => setGoogle(values.clientId.trim(), values.clientSecret.trim()),
    onSuccess: () => {
      toast({ message: replacing ? "Google credentials replaced" : "Google sign-in is on", tone: "ok" });
      onSaved();
    },
  });
  return (
    <FormDialog
      form={form}
      wide
      title={replacing ? "Replace Google credentials" : "Turn on Google sign-in"}
      submit={replacing ? "Save credentials" : "Turn on Google sign-in"}
      onClose={onClose}
      className="stack"
    >
      <ol className="server__steps">
        <li>In the Google Cloud console, create an OAuth client of type “Web application”.</li>
        <li>Add this authorized redirect URI to it:</li>
      </ol>
      <CopyField text={redirect} label="Redirect URI" />
      <ol className="server__steps" start={3}>
        <li>Paste the client ID and secret here.</li>
      </ol>
      <FormField name="clientId" label="Client ID">
        {(field) => (
          <Input
            id={field.id}
            name={field.name}
            mono
            autoFocus
            spellCheck={false}
            autoComplete="off"
            value={text(field.value)}
            onChange={(event) => field.onChange(event.target.value)}
            onBlur={field.onBlur}
            aria-invalid={field.error ? true : undefined}
            aria-describedby={field.describedBy}
            aria-required
          />
        )}
      </FormField>
      <SecretField name="clientSecret" label="Client secret" autoComplete="off" />
    </FormDialog>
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
