import { type FormEvent, useState } from "react";

import { clearUserPasskeys, resetUserPassword } from "../../api/security";
import { errorText } from "../../setup/screens";
import { Button, Checkbox, CopyField, Dialog, Field, Input, useToast } from "../../ui";
import type { AccessUser } from "./state";
import "./signin.css";

/** What the reset dialog shows once the server answered: the password to hand over, only this once. */
export function resetOutcome(answer: { password?: string } | undefined, typed: string): { shown: string | null; note: string } {
  if (answer?.password) return { shown: answer.password, note: "Copy it now and give it to them in person or over a channel you trust. It is not shown again." };
  if (typed) return { shown: null, note: "The password you typed is set. Give it to them over a channel you trust." };
  return { shown: null, note: "The password was reset." };
}

function ResetPasswordDialog({ user, onClose }: { user: AccessUser; onClose: () => void }) {
  const [custom, setCustom] = useState(false);
  const [password, setPassword] = useState("");
  const [temporary, setTemporary] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ shown: string | null; note: string } | null>(null);
  const typed = custom ? password : "";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const answer = await resetUserPassword(user.id, typed ? { password: typed, temporary } : { temporary });
      setResult(resetOutcome(answer, typed));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  if (result) {
    return (
      <Dialog open title={`New password for ${user.name}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="stack">
          {result.shown ? <CopyField text={result.shown} label="Temporary password" /> : null}
          <p className="access-dialog-note">{result.note}</p>
          {temporary ? <p className="access-dialog-note">They choose their own password the next time they sign in.</p> : null}
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      title={`Reset ${user.name}'s password`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="reset-password" busy={busy} disabled={custom && password.length < 8}>
            Reset password
          </Button>
        </>
      }
    >
      <form id="reset-password" className="stack" onSubmit={submit}>
        <p className="access-dialog-note">
          Their current password stops working. Their passkeys keep working. The server makes a new password unless you type one.
        </p>
        <Checkbox label="Type the new password myself" checked={custom} onChange={setCustom} />
        {custom ? (
          <Field label="New password" hint="At least 8 characters.">
            {(id) => <Input id={id} type="text" mono autoFocus autoComplete="off" spellCheck={false} value={password} onChange={(event) => setPassword(event.target.value)} />}
          </Field>
        ) : null}
        <Checkbox label="Ask them to choose a new password when they sign in" checked={temporary} onChange={setTemporary} />
        {error ? (
          <p className="access-signin__error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function ClearPasskeysDialog({ user, onClose }: { user: AccessUser; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  const clear = async () => {
    setBusy(true);
    setError("");
    try {
      await clearUserPasskeys(user.id);
      toast({ message: `Cleared ${user.name}'s passkeys`, tone: "ok" });
      onClose();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={`Clear ${user.name}'s passkeys?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void clear()}>
            Clear passkeys
          </Button>
        </>
      }
    >
      <p className="access-dialog-note">
        Every passkey on their account stops working, for example after a lost phone. If they have no password, reset it first so they can still
        sign in.
      </p>
      {error ? (
        <p className="access-signin__error" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}

/** Admin help with someone's sign-in: a password reset shown once, or clearing their passkeys. */
export function SignInActions({ user }: { user: AccessUser }) {
  const [open, setOpen] = useState<"reset" | "clear" | null>(null);
  return (
    <section className="access-signin" aria-labelledby="access-signin-title">
      <div className="access-subsection-head">
        <div>
          <h3 id="access-signin-title">Sign-in</h3>
          <p>Help when they are locked out or lost a device.</p>
        </div>
      </div>
      <div className="access-signin__actions">
        <Button size="sm" icon="lock" onClick={() => setOpen("reset")}>
          Reset password
        </Button>
        <Button size="sm" variant="danger" onClick={() => setOpen("clear")}>
          Clear passkeys
        </Button>
      </div>
      {open === "reset" ? <ResetPasswordDialog user={user} onClose={() => setOpen(null)} /> : null}
      {open === "clear" ? <ClearPasskeysDialog user={user} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}
