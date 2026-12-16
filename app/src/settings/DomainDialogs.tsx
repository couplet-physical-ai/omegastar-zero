import { type FormEvent, useState } from "react";

import { checkDomain, type DomainCheck, type DomainState, isDomainName, normalizeDomain, removeDomain, setDomain } from "../api/server";
import { errorText } from "../setup/screens";
import { Button, Dialog, Field, Input, StatusDot, useToast } from "../ui";
import { preflightLines, preflightVerdict } from "./domain";

/** The preflight answer: the verdict, one line per check, then the server's next steps in plain words. */
export function Preflight({ check }: { check: DomainCheck }) {
  const verdict = preflightVerdict(check);
  return (
    <section className="server__preflight" aria-label={`Checks for ${check.domain}`} aria-live="polite">
      <p className="server__verdict">
        <StatusDot tone={verdict.tone} label={verdict.label} />
      </p>
      <ul className="server__checks">
        {preflightLines(check).map((line) => (
          <li key={line.label} className="server__check">
            <StatusDot tone={line.tone} label={line.label} />
            <span className="server__check-detail">{line.detail}</span>
          </li>
        ))}
      </ul>
      {check.advice.length > 0 ? (
        <div className="server__advice">
          <h3 className="server__advice-title">Next steps</h3>
          <ol>
            {check.advice.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}

/** Add or change the domain: check DNS and port 443 first, then save. */
export function DomainDialog({ state, onClose, onSaved }: { state: DomainState; onClose: () => void; onSaved: (next: DomainState) => void }) {
  const [input, setInput] = useState(state.domain ?? "");
  const [check, setCheck] = useState<DomainCheck | null>(null);
  const [busy, setBusy] = useState<"check" | "save" | "skip" | null>(null);
  const [error, setError] = useState("");
  const toast = useToast();
  const name = normalizeDomain(input);
  const valid = isDomainName(name);
  const checked = check && check.domain === name ? check : null;
  const runCheck = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!valid) return;
    setBusy("check");
    setError("");
    try {
      const answer = await checkDomain(name);
      setCheck({ ...answer, domain: answer.domain || name });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(null);
    }
  };
  const save = async (skip: boolean) => {
    setBusy(skip ? "skip" : "save");
    setError("");
    try {
      const next = await setDomain(name, skip);
      toast({ message: `Using ${name}`, hint: "The server is getting a certificate now.", tone: "ok" });
      onSaved(next);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(null);
    }
  };
  const ready = checked?.ready === true;
  return (
    <Dialog
      open
      wide
      title={state.domain ? "Change the domain" : "Add a domain"}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {checked && !ready ? (
            <Button variant="ghost" busy={busy === "skip"} disabled={busy !== null} onClick={() => void save(true)}>
              Use it anyway
            </Button>
          ) : null}
          {ready ? (
            <Button variant="primary" busy={busy === "save"} disabled={busy !== null} onClick={() => void save(false)}>
              Use this domain
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="domain-form" busy={busy === "check"} disabled={!valid || busy !== null}>
              {checked ? "Check again" : "Check DNS"}
            </Button>
          )}
        </>
      }
    >
      <form id="domain-form" className="stack" onSubmit={runCheck}>
        <p className="settings__note">
          Point an A record for the domain at {state.public_ip ? <code>{state.public_ip}</code> : "the server's public address"} and open port 443.
          The server then gets a certificate from Let's Encrypt, and browsers, passkeys and Google sign-in work without warnings.
        </p>
        {state.domain ? (
          <p className="settings__note">Apps that already switched to {state.domain} keep working only while it still points here.</p>
        ) : null}
        <Field label="Domain" hint="Such as work.example.com" error={error || (input.trim() && !valid ? "Enter a name such as work.example.com, without https://." : undefined)}>
          {(id) => (
            <Input
              id={id}
              mono
              autoFocus
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              placeholder="work.example.com"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          )}
        </Field>
        {checked ? <Preflight check={checked} /> : null}
        {checked && !ready ? (
          <p className="settings__note">Use it anyway only when you know DNS is right and the check cannot see it, such as with split DNS.</p>
        ) : null}
      </form>
    </Dialog>
  );
}

export function RemoveDomainDialog({ domain, onClose, onRemoved }: { domain: string; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await removeDomain();
      toast({ message: `Removed ${domain}`, tone: "ok" });
      onRemoved();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={`Remove ${domain}?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void remove()}>
            Remove domain
          </Button>
        </>
      }
    >
      <p className="settings__note">The server goes back to its own certificate, and people reach it by its address again.</p>
      <p className="settings__note">
        Passkeys and Google sign-in stop working. Anyone who signs in only with a passkey will need a password reset from an admin.
      </p>
      {error ? (
        <p className="server__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
