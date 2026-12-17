import { useState } from "react";

import { removeCertificate, removeGoogle, removeHostname, type ServiceHost, setCertificate, setGoogle, setHostname } from "../api/server";
import { errorText } from "../setup/screens";
import { Button, CopyField, Dialog, FormDialog, formKey, SecretField, TextAreaField, TextField, useForm, useToast } from "../ui";
import { LoadFile } from "./LoadFile";
import {
  certificateRules,
  certificateServerCodes,
  certificateServerFields,
  type CertificateValues,
  googleRules,
  googleServerCodes,
  googleServerFields,
  type GoogleValues,
  hostnameRules,
  hostnameServerCodes,
  type HostnameValues,
} from "./rules";

function ErrorLine({ text }: { text: string }) {
  return text ? (
    <p className="server__error" role="alert">
      {text}
    </p>
  ) : null;
}

// "Load file" comes after its field in the page, though CSS puts it on the field's label line.
// The dialog focuses its first input, and that must be the field rather than the hidden file input.
const PEM_FILES = ".pem,.crt,.cer,.key,text/plain";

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
        <TextAreaField name="cert" label="Certificate chain" className="server__pem" rows={6} mono spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" />
        <LoadFile label="Load file" field="certificate chain" accept={PEM_FILES} className="server__file" onText={(value) => form.set("cert", value)} />
      </div>
      <div className="server__pem-field">
        <TextAreaField
          name="privateKey"
          label="Private key"
          hint="Sent once over this connection and stored only on the server."
          className="server__pem"
          rows={5}
          mono
          secret
          placeholder="-----BEGIN PRIVATE KEY-----"
        />
        <LoadFile label="Load file" field="private key" accept={PEM_FILES} className="server__file" onText={(value) => form.set("privateKey", value)} />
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
      <TextField name="clientId" label="Client ID" mono autoFocus spellCheck={false} autoCapitalize="off" autoComplete="off" />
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

/** Gives a service its own host (`server.hostnames.set`), or changes the one it has. */
export function HostnameDialog({ host, domain, onClose, onSaved }: { host: ServiceHost | null; domain: string | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: formKey("settings", "hostname", host?.service ?? "new"),
    initial: { service: host?.service ?? "", prefix: host?.prefix ?? "", upstream: host?.upstream ?? "", port: host?.port ? String(host.port) : "" },
    rules: hostnameRules,
    serverCodes: hostnameServerCodes,
    onSubmit: (values: HostnameValues) => {
      const port = values.port.trim();
      return setHostname(values.service.trim(), { prefix: values.prefix.trim().toLowerCase(), upstream: values.upstream.trim(), ...(port ? { port: Number(port) } : {}) });
    },
    onSuccess: () => {
      toast({ message: host ? "Service address saved" : "Service address added", tone: "ok" });
      onSaved();
    },
  });
  const prefix = form.values.prefix.trim().toLowerCase() || "<name>";
  return (
    <FormDialog form={form} title={host ? `Change ${host.service}` : "Add a service address"} submit="Save" onClose={onClose} className="stack">
      <p className="settings__note">
        The server forwards the address to the service, websockets included; the service does its own sign-in.
        {domain ? ` A DNS record for ${prefix}.${domain} (or *.${domain}) must point at this server.` : " Without a domain, the service gets a port of its own."}
      </p>
      {host ? null : <TextField name="service" label="Service" mono hint="Its id, such as erp." autoComplete="off" spellCheck={false} />}
      <TextField name="prefix" label="Name" mono hint={domain ? `Served at ${prefix}.${domain}` : "Used once the server has a domain."} autoComplete="off" spellCheck={false} />
      <TextField name="upstream" label="Upstream" mono hint="Plain-HTTP host:port of the service." placeholder="10.0.0.5:8080" autoComplete="off" spellCheck={false} />
      <TextField name="port" label="Port" mono hint="Without a domain. Leave it empty for the first free one from 7446." inputMode="numeric" autoComplete="off" />
    </FormDialog>
  );
}

/** Asks before a service loses its own host (`server.hostnames.remove`). */
export function RemoveHostnameDialog({ host, onClose, onRemoved }: { host: ServiceHost; onClose: () => void; onRemoved: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => removeHostname(host.service),
    onSuccess: () => {
      toast({ message: `${host.service} no longer has its own address`, tone: "ok" });
      onRemoved();
    },
  });
  return (
    <FormDialog
      danger
      form={form}
      title={`Remove the address of ${host.service}?`}
      description={`${host.url ?? "Its address"} stops answering. The service itself keeps running.`}
      submit="Remove"
      onClose={onClose}
    />
  );
}
