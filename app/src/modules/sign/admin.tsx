import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { toBase64 } from "../../api/transport";
import { useLoad } from "../../shell/useLoad";
import { Button, Input, Skeleton, Spinner, StatusDot, Switch, type Tone, useToast } from "../../ui";
import { errorText, signApi } from "./api";
import { formatDate, plural } from "./format";
import { Confirm, CopyLink, KeyValues, Section } from "./parts";
import type { AdminStatus, Certificate } from "./types";

/** How often the page asks for progress while an install runs; tests shorten it. */
export const adminTiming = { pollMs: 2000 };

const HEALTH: Record<AdminStatus["health"], { label: string; tone: Tone }> = {
  ready: { label: "Ready", tone: "ok" },
  starting: { label: "Starting", tone: "warn" },
  stopped: { label: "Stopped", tone: "neutral" },
  missing: { label: "Not installed", tone: "neutral" },
  failed: { label: "Failed", tone: "error" },
};

function Install({ status, onStatus }: { status: AdminStatus; onStatus: (status: AdminStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const installing = status.phase === "installing";
  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      onStatus(await signApi.adminInstall());
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sign-stack">
      {status.phase === "failed" ? (
        <p className="sign-error" role="alert">
          The last install stopped: {status.error ?? "no reason given"}.
        </p>
      ) : (
        <p>
          Sign runs a signing service on this server. Recipients open their links on its own address, and signed PDFs carry a certificate. Installing pulls its image
          and takes a few minutes.
        </p>
      )}
      {installing ? (
        <p className="sign-progress" role="status">
          <Spinner size={14} label="Installing" />
          <span>{status.step ?? "Installing"}…</span>
        </p>
      ) : (
        <div>
          <Button variant="primary" busy={busy} onClick={() => void install()}>
            {status.phase === "failed" ? "Try the install again" : "Install Sign"}
          </Button>
        </div>
      )}
      {error ? (
        <p className="sign-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CertificateSection({ certificate, onChanged }: { certificate: Certificate | null; onChanged: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const fileId = useId();
  const passId = useId();
  const input = useRef<HTMLInputElement>(null);

  const upload = async () => {
    if (!file) {
      setError("Pick a .p12 file.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await signApi.setCertificate(toBase64(bytes), passphrase);
      toast({ message: "Certificate installed", tone: "ok" });
      setFile(null);
      setPassphrase("");
      if (input.current) input.current.value = "";
      onChanged();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sign-stack">
      {certificate ? (
        <KeyValues
          rows={[
            ["Kind", certificate.source === "custom" ? "Issued by a certificate authority" : "Self-signed"],
            ["Subject", <span key="subject" className="sign-wrap">{certificate.subject}</span>],
            ["Issuer", <span key="issuer" className="sign-wrap">{certificate.issuer}</span>],
            ["Valid until", formatDate(certificate.not_after)],
            ["SHA-256", <code key="sha" className="sign-wrap">{certificate.sha256}</code>],
          ]}
        />
      ) : (
        <p className="sign-muted">No certificate yet.</p>
      )}
      <p className="sign-muted">
        PDF readers trust a signature when a certificate authority issued its certificate. Upload one as a .p12 file with its passphrase; it replaces the self-signed one.
      </p>
      <form
        className="sign-cert-form"
        onSubmit={(event) => {
          event.preventDefault();
          void upload();
        }}
      >
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={fileId}>
            Certificate (.p12)
          </label>
          <input ref={input} id={fileId} type="file" accept=".p12,.pfx,application/x-pkcs12" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={passId}>
            Passphrase
          </label>
          <Input id={passId} type="password" autoComplete="off" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
        </div>
        <div className="sign-actions">
          <Button type="submit" busy={busy}>
            Upload certificate
          </Button>
          {certificate?.source === "custom" ? (
            <Button variant="ghost" onClick={() => setResetting(true)}>
              Reset to self-signed
            </Button>
          ) : null}
        </div>
      </form>
      {error ? (
        <p className="sign-error" role="alert">
          {error}
        </p>
      ) : null}
      {resetting ? (
        <Confirm
          title="Go back to a self-signed certificate?"
          confirm="Reset"
          danger
          onClose={() => setResetting(false)}
          onConfirm={async () => {
            await signApi.resetCertificate();
            setResetting(false);
            toast({ message: "A new self-signed certificate is in place", tone: "ok" });
            onChanged();
          }}
        >
          <p>Documents signed from now on carry a new self-signed certificate. Documents already signed keep theirs.</p>
        </Confirm>
      ) : null}
    </div>
  );
}

function HookForm({ status, onStatus }: { status: AdminStatus; onStatus: (status: AdminStatus) => void }) {
  const toast = useToast();
  const [value, setValue] = useState(status.hook_url ?? "");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const hint = useId();
  const save = async () => {
    setBusy(true);
    try {
      onStatus(await signApi.adminReconfigure(value.trim()));
      toast({ message: "Hook address saved", tone: "ok" });
    } catch (failure) {
      toast({ message: "The hook address was not saved", hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="sign-inline-form sign-inline-form--grow"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="ui-field">
        <label className="ui-field__label" htmlFor={id}>
          Hook address
        </label>
        <Input id={id} mono value={value} aria-describedby={hint} onChange={(event) => setValue(event.target.value)} />
        <span className="ui-field__hint" id={hint}>
          Where the signing service reports views and signatures. Leave it empty for the default.
        </span>
      </div>
      <Button type="submit" size="sm" busy={busy}>
        Save
      </Button>
    </form>
  );
}

/** `/sign/admin`: install, turn on and off, the certificate, the hook address and who has an account. */
export function AdminPage({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const loaded = useLoad(() => signApi.adminStatus(), "admin");
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const current = status ?? loaded.data ?? null;
  const phase = current?.phase;
  const changedRef = useRef(onChanged);
  useEffect(() => {
    changedRef.current = onChanged;
  });

  useEffect(() => {
    if (phase !== "installing") return undefined;
    let live = true;
    const timer = setInterval(() => {
      signApi.adminStatus().then(
        (next) => {
          if (!live) return;
          setStatus(next);
          if (next.phase !== "installing") changedRef.current();
        },
        () => undefined,
      );
    }, adminTiming.pollMs);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [phase]);

  if (!current) {
    if (loaded.error) {
      return (
        <div className="sign-error" role="alert">
          <span>The Sign status could not be loaded. {errorText(loaded.error)}</span>
          <Button size="sm" onClick={loaded.reload}>
            Try again
          </Button>
        </div>
      );
    }
    return (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading the Sign status">
        <Skeleton height={28} />
        <Skeleton height={28} />
      </div>
    );
  }

  const act = async (name: string, work: () => Promise<AdminStatus | { people: number }>, done: (answer: AdminStatus | { people: number }) => string) => {
    setBusy(name);
    try {
      const answer = await work();
      if ("phase" in answer) setStatus(answer);
      toast({ message: done(answer), tone: "ok" });
      onChanged();
    } catch (failure) {
      toast({ message: "That did not work", hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  const health = HEALTH[current.health];
  const installed = current.phase === "installed";
  let problem: ReactNode = null;
  if (current.problem) {
    problem = (
      <div className="sign-notice" role="alert">
        <p className="sign-strong">{current.problem.message}</p>
        {current.problem.hint ? <p>{current.problem.hint}</p> : null}
        <p className="sign-muted sign-small">
          Code <code>{current.problem.code}</code>
        </p>
      </div>
    );
  }

  return (
    <div className="sign-admin">
      {problem}
      <Section id="sign-a-status" title="Service">
        <KeyValues
          rows={[
            ["State", installed ? (current.enabled ? "Installed and on" : "Installed, turned off") : current.phase === "installing" ? "Installing" : current.phase === "failed" ? "Install failed" : "Not installed"],
            ["Health", <StatusDot key="health" tone={health.tone} label={health.label} />],
            ["Image", <code key="image" className="sign-wrap">{current.image}</code>],
            ["Signing address", current.public_url ? <span key="url" className="sign-wrap">{current.public_url}</span> : <span key="url" className="sign-muted">Not set</span>],
            ["People with an account", plural(current.people, "person", "people")],
          ]}
        />
        {installed ? (
          <div className="sign-actions">
            <span className="sign-inline-form">
              <Switch
                checked={current.enabled}
                disabled={busy !== null}
                label="Sign turned on"
                onChange={(on) => void act("toggle", on ? signApi.adminEnable : signApi.adminDisable, () => (on ? "Sign turned on" : "Sign turned off; its data stays"))}
              />
              <span aria-hidden="true">{current.enabled ? "On" : "Off"}</span>
            </span>
            <Button size="sm" busy={busy === "sync"} onClick={() => void act("sync", signApi.adminSync, (answer) => `${plural("people" in answer ? answer.people : 0, "person", "people")} have an account`)}>
              Give everyone with Sign access an account now
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>
              Remove
            </Button>
          </div>
        ) : (
          <Install status={current} onStatus={setStatus} />
        )}
      </Section>
      {installed ? (
        <>
          <Section id="sign-a-cert" title="Signing certificate">
            <CertificateSection certificate={current.certificate} onChanged={() => void signApi.adminStatus().then(setStatus, () => undefined)} />
          </Section>
          <Section id="sign-a-hook" title="Hook">
            <HookForm key={current.hook_url ?? ""} status={current} onStatus={setStatus} />
            {current.hook_url ? (
              <div className="sign-links__row">
                <code className="sign-links__url">{current.hook_url}</code>
                <CopyLink text={current.hook_url} label="Copy hook address">
                  Copy hook address
                </CopyLink>
              </div>
            ) : null}
          </Section>
        </>
      ) : null}
      {removing ? (
        <Confirm
          title="Remove Sign?"
          confirm="Remove"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            setStatus(await signApi.adminRemove());
            setRemoving(false);
            toast({ message: "Sign removed; its data stays for a later install", tone: "ok" });
            onChanged();
          }}
        >
          <p>The signing service stops and is taken off the server. Documents, templates and accounts stay, and come back with a later install.</p>
        </Confirm>
      ) : null}
    </div>
  );
}
