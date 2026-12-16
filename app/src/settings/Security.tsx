import { type FormEvent, useEffect, useState } from "react";

import { ApiError } from "../api/client";
import { openExternal } from "../api/external";
import {
  deletePasskey,
  loadSecurity,
  type Passkey,
  registerPasskey,
  renamePasskey,
  savePassword,
  type Security as SecurityState,
  stopPassword,
} from "../api/security";
import { inTauri } from "../api/tauri";
import { errorText } from "../setup/screens";
import { useRouter } from "../shell/router";
import { useSession } from "../shell/session";
import { useLoad } from "../shell/useLoad";
import { Button, Dialog, EmptyState, Field, GroupHeader, Icon, Input, List, ListItem, Spinner, useToast } from "../ui";
import {
  canAddPasskey,
  canDeletePasskey,
  canStopPassword,
  lastCredentialText,
  MIN_PASSWORD,
  NO_DOMAIN,
  passkeyMeta,
  passkeyResult,
  passwordProblem,
  signInSummary,
} from "./credentials";
import { formatDate } from "./format";
import "./security.css";

const BACK = "/settings/security";

type Open =
  | { kind: "rename"; passkey: Passkey }
  | { kind: "delete"; passkey: Passkey }
  | { kind: "password"; mode: "change" | "set" }
  | { kind: "stop" }
  | null;

function failureText(failure: unknown): string {
  return lastCredentialText(failure) ?? errorText(failure);
}

function RenameDialog({ passkey, onClose, onDone }: { passkey: Passkey; onClose: () => void; onDone: () => void }) {
  const [label, setLabel] = useState(passkey.label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await renamePasskey(passkey.id, label.trim());
      toast({ message: "Passkey renamed", tone: "ok" });
      onDone();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Rename passkey"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="rename-passkey" busy={busy} disabled={!label.trim() || label.trim() === passkey.label}>
            Save
          </Button>
        </>
      }
    >
      <form id="rename-passkey" className="stack" onSubmit={submit}>
        <Field label="Name" hint="Such as the device or password manager it lives in." error={error || undefined}>
          {(id) => <Input id={id} autoFocus maxLength={100} value={label} onChange={(event) => setLabel(event.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}

function DeleteDialog({ passkey, security, onClose, onDone }: { passkey: Passkey; security: SecurityState; onClose: () => void; onDone: () => void }) {
  const verdict = canDeletePasskey(security);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await deletePasskey(passkey.id);
      toast({ message: `Deleted “${passkey.label}”`, tone: "ok" });
      onDone();
    } catch (failure) {
      setError(failureText(failure));
      setBusy(false);
    }
  };
  if (!verdict.allowed) {
    return (
      <Dialog open title="You need this passkey" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        <p className="settings__note">{verdict.reason}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      title={`Delete “${passkey.label}”?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void remove()}>
            Delete passkey
          </Button>
        </>
      }
    >
      <p className="settings__note">
        It stops working for this server right away. The device or password manager may still list it; you can remove it there too.
      </p>
      {error ? (
        <p className="security__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

function PasswordDialog({ mode, onClose, onDone }: { mode: "change" | "set"; onClose: () => void; onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "current" | "confirm"; text: string } | null>(null);
  const toast = useToast();
  const problem = passwordProblem(next, confirm, mode === "change" ? current : undefined);
  const ready = next.length >= MIN_PASSWORD && confirm === next && !problem && (mode === "set" || Boolean(current));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await savePassword(next, mode === "change" ? current : undefined);
      toast({ message: mode === "change" ? "Password changed" : "Password set", tone: "ok" });
      onDone();
    } catch (failure) {
      const wrongCurrent = failure instanceof ApiError && mode === "change" && (failure.code === "wrong_password" || failure.status === 401);
      setError({ field: wrongCurrent ? "current" : "confirm", text: errorText(failure) });
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={mode === "change" ? "Change your password" : "Set a password"}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="password-form" busy={busy} disabled={!ready}>
            {mode === "change" ? "Change password" : "Set password"}
          </Button>
        </>
      }
    >
      <form id="password-form" className="stack" onSubmit={submit}>
        {mode === "set" ? <p className="settings__note">You can then sign in with your email and this password, as well as with a passkey.</p> : null}
        {mode === "change" ? (
          <Field label="Current password" error={error?.field === "current" ? error.text : undefined}>
            {(id) => (
              <Input id={id} type="password" autoFocus autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} />
            )}
          </Field>
        ) : null}
        <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`} error={problem && problem !== "The two passwords do not match." ? problem : undefined}>
          {(id) => (
            <Input id={id} type="password" autoFocus={mode === "set"} autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} />
          )}
        </Field>
        <Field
          label="Confirm new password"
          error={(error?.field === "confirm" ? error.text : undefined) ?? (problem === "The two passwords do not match." ? problem : undefined)}
        >
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} />}
        </Field>
      </form>
    </Dialog>
  );
}

function StopDialog({ security, onClose, onDone }: { security: SecurityState; onClose: () => void; onDone: () => void }) {
  const verdict = canStopPassword(security);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const stop = async () => {
    setBusy(true);
    setError("");
    try {
      await stopPassword();
      toast({ message: "You now sign in with a passkey only", tone: "ok" });
      onDone();
    } catch (failure) {
      setError(failureText(failure));
      setBusy(false);
    }
  };
  if (!verdict.allowed) {
    return (
      <Dialog open title="Keep your password for now" onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        <p className="settings__note">{verdict.reason}</p>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      title="Stop using a password?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void stop()}>
            Stop using a password
          </Button>
        </>
      }
    >
      <p className="settings__note">
        Your password stops working right away. From then on you sign in with {security.passkeys.length === 1 ? "your passkey" : "one of your passkeys"}{" "}
        only. You can set a new password here later.
      </p>
      {error ? (
        <p className="security__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/** The no-domain explanation; admins get a way to Server settings. */
function NeedsDomain({ isAdmin, onOpenServer }: { isAdmin: boolean; onOpenServer: () => void }) {
  return (
    <div className="security__blocked">
      <p className="security__blocked-text">{NO_DOMAIN}</p>
      {isAdmin ? (
        <div className="security__blocked-action">
          <span className="muted">Add one in Server settings, then come back here.</span>
          <Button size="sm" icon="server" onClick={onOpenServer}>
            Open Server settings
          </Button>
        </div>
      ) : (
        <p className="security__blocked-text muted">Ask an admin to give this server a domain.</p>
      )}
    </div>
  );
}

/** While the system browser registers a passkey, the page refreshes whenever the app comes back to the front. */
function useRefreshOnReturn(active: boolean, refresh: () => void) {
  useEffect(() => {
    if (!active) return undefined;
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, refresh]);
}

/** Reads `?passkey=` once after the browser comes back from adding one, and drops it from the address. */
function takePasskeyResult(): ReturnType<typeof passkeyResult> {
  const url = new URL(window.location.href);
  const result = passkeyResult(url.searchParams.get("passkey"));
  if (url.searchParams.has("passkey")) {
    url.searchParams.delete("passkey");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }
  return result;
}

export function Security() {
  const { isAdmin } = useSession();
  const toast = useToast();
  const [returned] = useState(takePasskeyResult);
  useEffect(() => {
    if (returned) toast(returned);
  }, [returned, toast]);
  const { navigate } = useRouter();
  const security = useLoad(loadSecurity, "security");
  const [open, setOpen] = useState<Open>(null);
  const [adding, setAdding] = useState<"idle" | "opening" | "waiting">("idle");
  const [addError, setAddError] = useState("");
  const native = inTauri();
  const reload = security.reload;
  useRefreshOnReturn(adding === "waiting", reload);
  const done = () => {
    setOpen(null);
    reload();
  };
  const add = async () => {
    setAdding("opening");
    setAddError("");
    try {
      const { url } = await registerPasskey(BACK);
      if (native) {
        await openExternal(url);
        setAdding("waiting");
      } else {
        window.location.assign(url);
      }
    } catch (failure) {
      setAddError(errorText(failure));
      setAdding("idle");
    }
  };
  if (security.loading && !security.data) return <Spinner />;
  if (security.error && !security.data) {
    return <EmptyState title="Sign-in settings did not load" body={errorText(security.error)} action={<Button onClick={reload}>Try again</Button>} />;
  }
  const data = security.data;
  if (!data) return null;
  const addVerdict = canAddPasskey(data);
  return (
    <div className="settings__modules security">
      <p className="settings__note">{signInSummary(data)}</p>
      <section className="settings__group" aria-labelledby="security-passkeys">
        <GroupHeader
          label={<span id="security-passkeys">Passkeys</span>}
          count={data.passkeys.length}
          action={
            addVerdict.allowed ? (
              <Button size="sm" icon="plus" busy={adding === "opening"} onClick={() => void add()}>
                Add a passkey
              </Button>
            ) : null
          }
        />
        {adding === "waiting" ? (
          <div className="security__waiting" aria-live="polite">
            <Spinner size={14} label="Waiting" />
            <span>Finish adding the passkey in your browser, then come back here.</span>
            <Button
              size="sm"
              onClick={() => {
                setAdding("idle");
                reload();
              }}
            >
              Done
            </Button>
          </div>
        ) : null}
        {addError ? (
          <p className="security__error security__error--row" role="alert">
            {addError}
          </p>
        ) : null}
        {!data.passkeys_available ? <NeedsDomain isAdmin={isAdmin} onOpenServer={() => navigate("/settings/server")} /> : null}
        {data.passkeys.length > 0 ? (
          <List label="Your passkeys">
            {data.passkeys.map((passkey) => (
              <ListItem
                key={passkey.id}
                leading={
                  <span className="settings__module-icon" aria-hidden="true">
                    <Icon name="key" size={15} />
                  </span>
                }
                title={passkey.label}
                meta={<span className="security__meta">{passkeyMeta(passkey, formatDate)}</span>}
                trailing={
                  <span className="security__actions">
                    <Button size="sm" variant="ghost" aria-label={`Rename ${passkey.label}`} onClick={() => setOpen({ kind: "rename", passkey })}>
                      Rename
                    </Button>
                    <Button size="sm" variant="danger" aria-label={`Delete ${passkey.label}`} onClick={() => setOpen({ kind: "delete", passkey })}>
                      Delete
                    </Button>
                  </span>
                }
              />
            ))}
          </List>
        ) : data.passkeys_available ? (
          <p className="settings__group-empty">
            No passkeys yet. A passkey signs you in with your fingerprint, face or device PIN instead of a password, and it cannot be phished.
          </p>
        ) : null}
      </section>
      <section className="settings__group" aria-labelledby="security-password">
        <GroupHeader label={<span id="security-password">Password</span>} />
        <List label="Password">
          <ListItem
            leading={
              <span className="settings__module-icon" aria-hidden="true">
                <Icon name="lock" size={15} />
              </span>
            }
            title={data.password ? "Password" : "No password"}
            meta={
              data.password_temporary
                ? "Your password is temporary. Change it to one only you know."
                : data.password
                  ? "You can sign in with your email and password."
                  : "You sign in with a passkey only."
            }
            trailing={
              <span className="security__actions">
                {data.password ? (
                  <>
                    {data.passkeys_available ? (
                      <Button size="sm" variant="ghost" onClick={() => setOpen({ kind: "stop" })}>
                        Stop using a password
                      </Button>
                    ) : null}
                    <Button size="sm" onClick={() => setOpen({ kind: "password", mode: "change" })}>
                      Change password
                    </Button>
                  </>
                ) : (
                  <Button size="sm" onClick={() => setOpen({ kind: "password", mode: "set" })}>
                    Set a password
                  </Button>
                )}
              </span>
            }
          />
        </List>
      </section>
      {open?.kind === "rename" ? <RenameDialog passkey={open.passkey} onClose={() => setOpen(null)} onDone={done} /> : null}
      {open?.kind === "delete" ? <DeleteDialog passkey={open.passkey} security={data} onClose={() => setOpen(null)} onDone={done} /> : null}
      {open?.kind === "password" ? <PasswordDialog mode={open.mode} onClose={() => setOpen(null)} onDone={done} /> : null}
      {open?.kind === "stop" ? <StopDialog security={data} onClose={() => setOpen(null)} onDone={done} /> : null}
    </div>
  );
}
