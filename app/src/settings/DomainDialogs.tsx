import { useRef, useState } from "react";

import { checkDomain, type DomainCheck, type DomainState, normalizeDomain, removeDomain, setDomain } from "../api/server";
import { errorText } from "../setup/screens";
import { Button, Dialog, FormField, formKey, FormStatus, Input, StatusDot, useForm, useToast } from "../ui";
import { preflightLines, preflightVerdict } from "./domain";
import { domainRule, domainServerCodes } from "./rules";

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
  const [check, setCheck] = useState<DomainCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const skip = useRef(false);
  const toast = useToast();
  const form = useForm({
    formKey: formKey("settings", "domain"),
    initial: { domain: state.domain ?? "" },
    rules: { domain: domainRule },
    serverCodes: domainServerCodes,
    onSubmit: (values: { domain: string }) => setDomain(normalizeDomain(values.domain), skip.current),
    onSuccess: (next, values) => {
      toast({ message: `Using ${normalizeDomain(values.domain)}`, hint: "The server is getting a certificate now.", tone: "ok" });
      onSaved(next);
    },
  });
  const name = normalizeDomain(form.values.domain);
  const checked = check && check.domain === name ? check : null;
  const ready = checked?.ready === true;
  const busy = checking || form.submitting;
  // The preflight is a step on the way, not the save, so it keeps the draft and reports through the form.
  const runCheck = async () => {
    if (!form.check()) return;
    setChecking(true);
    try {
      const answer = await checkDomain(name);
      setCheck({ ...answer, domain: answer.domain || name });
    } catch (failure) {
      form.fail(failure);
    } finally {
      setChecking(false);
    }
  };
  const save = (skipChecks: boolean) => {
    skip.current = skipChecks;
    setSkipping(skipChecks);
    void form.submit();
  };
  return (
    <Dialog
      open
      wide
      title={state.domain ? "Change the domain" : "Add a domain"}
      onClose={onClose}
      footer={
        <>
          <Button
            onClick={() => {
              form.discard();
              onClose();
            }}
            disabled={busy}
          >
            Cancel
          </Button>
          {checked && !ready ? (
            <Button variant="ghost" busy={form.submitting && skipping} disabled={busy} onClick={() => save(true)}>
              Use it anyway
            </Button>
          ) : null}
          {ready ? (
            <Button variant="primary" type="submit" form={form.id} busy={form.submitting && !skipping} disabled={busy}>
              Use this domain
            </Button>
          ) : (
            <Button variant="primary" type="submit" form={form.id} busy={checking} disabled={busy}>
              {checked ? "Check again" : "Check DNS"}
            </Button>
          )}
        </>
      }
    >
      <form
        {...form.formProps}
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          if (ready) save(false);
          else void runCheck();
        }}
      >
        <FormStatus form={form} />
        <p className="settings__note">
          Point an A record for the domain at {state.public_ip ? <code>{state.public_ip}</code> : "the server's public address"} and open port 443.
          The server then gets a certificate from Let's Encrypt, and browsers, passkeys and Google sign-in work without warnings.
        </p>
        {state.domain ? (
          <p className="settings__note">Apps that already switched to {state.domain} keep working only while it still points here.</p>
        ) : null}
        <FormField form={form} name="domain" label="Domain" hint="Such as work.example.com">
          {(field) => (
            <Input
              id={field.id}
              name={field.name}
              mono
              autoFocus
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              placeholder="work.example.com"
              value={typeof field.value === "string" ? field.value : ""}
              onChange={(event) => field.onChange(event.target.value)}
              onBlur={field.onBlur}
              aria-invalid={field.error ? true : undefined}
              aria-describedby={field.describedBy}
              aria-required
            />
          )}
        </FormField>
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
