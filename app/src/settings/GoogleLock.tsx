import { useEffect, useId, useRef, useState } from "react";

import { api } from "../api/client";
import { errorText } from "../setup/screens";
import { useLoad } from "../shell/useLoad";
import { Button, Dialog, Form, formKey, List, ListItem, Spinner, StatusDot, Switch, TextAreaField, useForm, useToast } from "../ui";
import { FromCode } from "../ui/fromCode";
import { formatDate } from "./format";
import {
  emailAllowed,
  type GoogleLock as Lock,
  loadGoogleLock,
  lockBlocker,
  lockRules,
  lockServerCodes,
  lockServerFields,
  lockTestPath,
  type LockValues,
  parseDomains,
  setGoogleLock,
} from "./googleLockRules";

type Navigate = (url: string) => void;

const goTo: Navigate = (url) => window.location.assign(url);

/// Whether the test sign-in just came back refused (`?google_lock_test=refused`).
function refusedTest(): boolean {
  return new URLSearchParams(window.location.search).get("google_lock_test") === "refused";
}

/** The way back when no one can sign in: run on the server. */
const LOCK_OFF = "omzero server google-lock-off";

const HINT =
  "Public share links, NDA signing pages and guest links stop working while this is on. API keys keep working. " +
  "Every page of the server and its services asks for Google first. The password apps keep their own sign-in.";

function LockForm({ lock, navigate }: { lock: Lock; navigate: Navigate }) {
  const toast = useToast();
  const [current, setCurrent] = useState(lock);
  const [asking, setAsking] = useState(false);
  const cancelId = useId();
  // The question opens on Cancel, so turning the lock on takes a deliberate press.
  useEffect(() => {
    if (asking) document.getElementById(cancelId)?.focus();
  }, [asking, cancelId]);
  // What the next save asks for: the switch's new position, or the current one when only the domains change.
  const target = useRef(lock.enabled);
  const form = useForm({
    formKey: formKey("settings", "google-lock"),
    initial: { domains: lock.domains.join(", ") },
    rules: lockRules,
    serverFields: lockServerFields,
    serverCodes: lockServerCodes,
    afterSuccess: "keep",
    onSubmit: (values: LockValues) => setGoogleLock(target.current, parseDomains(values.domains)),
    onSuccess: (saved) => {
      const changed = saved.enabled !== current.enabled;
      setCurrent(saved);
      target.current = saved.enabled;
      toast({ message: changed ? (saved.enabled ? "Only Google sign-in is allowed" : "All sign-in methods are allowed") : "Domains saved", tone: "ok" });
    },
  });
  const domains = parseDomains(form.values.domains);
  const blocker = current.enabled ? null : lockBlocker(current, domains);
  const send = async (enabled: boolean) => {
    target.current = enabled;
    if (!(await form.submit())) target.current = current.enabled;
  };
  const turn = (on: boolean) => {
    if (!on) {
      void send(false);
      return;
    }
    if (form.check()) setAsking(true);
  };
  const confirm = async () => {
    await send(true);
    setAsking(false);
  };
  const test = () => {
    if (!form.check()) return;
    navigate(api.url(lockTestPath(domains)));
  };
  const tested = current.tested_email;
  const allowed = emailAllowed(tested, domains);
  return (
    <div className="server__lock">
      <Form form={form} aria-label="Google sign-in lock" className="stack">
        <TextAreaField
          name="domains"
          label="Allowed email domains"
          hint="Separate them with commas or new lines, such as example.com."
          rows={2}
          mono
          spellCheck={false}
          placeholder="example.com"
        />
        <div className="server__lock-test">
          <Button size="sm" icon="user" disabled={!current.google_configured || form.submitting} onClick={test}>
            Test Google sign-in
          </Button>
          {current.enabled ? (
            <Button size="sm" disabled={form.submitting} onClick={() => void send(true)}>
              Save domains
            </Button>
          ) : null}
          {refusedTest() ? <span className="muted">The last test used an address outside these domains.</span> : null}
          {tested ? (
            <span className="server__lock-result">
              <StatusDot tone={allowed ? "ok" : "warn"} label={`Signed in as ${tested}`} />
              {current.tested_at ? <span className="muted">{formatDate(current.tested_at, "")}</span> : null}
              {allowed ? null : <span className="muted">Not in these domains.</span>}
            </span>
          ) : null}
        </div>
        <List label="Google sign-in lock">
          <ListItem
            title="Only allow Google sign-in"
            meta={blocker ?? "Everyone must sign in with a Google Workspace account in these domains."}
            trailing={
              <span className="settings__toggle">
                {form.submitting ? <Spinner size={12} label="Saving" /> : <StatusDot tone={current.enabled ? "ok" : "neutral"} label={current.enabled ? "On" : "Off"} />}
                <Switch checked={current.enabled} label="Only allow Google sign-in" disabled={Boolean(blocker) || form.submitting} onChange={turn} />
              </span>
            }
          />
        </List>
        <p className="settings__note">{HINT}</p>
        <FromCode summary="If everyone is locked out" cli={LOCK_OFF} />
      </Form>
      {asking ? (
        <Dialog
          open
          title="Only allow Google sign-in?"
          onClose={() => setAsking(false)}
          footer={
            <>
              <Button id={cancelId} onClick={() => setAsking(false)} disabled={form.submitting}>
                Cancel
              </Button>
              <Button variant="primary" busy={form.submitting} onClick={() => void confirm()}>
                Turn on
              </Button>
            </>
          }
        >
          <p className="settings__note">Everyone must sign in with a Google Workspace account in {domains.join(", ")}.</p>
          <p className="settings__note">{HINT}</p>
          {/* Open before it is turned on: the way back is the one thing to know first. */}
          <FromCode summary="If everyone is locked out, an admin on the server turns it off" cli={LOCK_OFF} open />
        </Dialog>
      ) : null}
    </div>
  );
}

/** The Google-only sign-in lock under Google sign-in. Servers without the lock show nothing. */
export function GoogleLock({ navigate = goTo }: { navigate?: Navigate }) {
  const lock = useLoad(loadGoogleLock, "google-lock");
  if (lock.loading && !lock.data) return <Spinner />;
  if (!lock.data) {
    if (!lock.error || lock.error.status === 404 || lock.error.status === 405) return null;
    return (
      <p className="server__error server__error--row" role="alert">
        The sign-in lock did not load. {errorText(lock.error)}
      </p>
    );
  }
  return <LockForm lock={lock.data} navigate={navigate} />;
}
