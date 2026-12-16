import { useState } from "react";

import { clearUserPasskeys, resetUserPassword } from "../../api/security";
import { errorText } from "../../setup/screens";
import { Button, CheckboxField, CopyField, Dialog, FormDialog, formKey, TextField, useForm, useToast } from "../../ui";
import { resetPasswordRules, resetPasswordServerCodes, type ResetPasswordValues } from "./rules";
import type { AccessUser } from "./state";
import "./signin.css";

/** What the reset dialog shows once the server answered: the password to hand over, only this once. */
export function resetOutcome(answer: { password?: string } | undefined, typed: string): { shown: string | null; note: string } {
  if (answer?.password) return { shown: answer.password, note: "Copy it now and give it to them in person or over a channel you trust. It is not shown again." };
  if (typed) return { shown: null, note: "The password you typed is set. Give it to them over a channel you trust." };
  return { shown: null, note: "The password was reset." };
}

const RESET_START: ResetPasswordValues = { custom: false, password: "", temporary: true };

function ResetPasswordDialog({ user, onClose }: { user: AccessUser; onClose: () => void }) {
  const [result, setResult] = useState<{ shown: string | null; note: string; temporary: boolean } | null>(null);
  const form = useForm({
    formKey: formKey("access", "reset-password", user.id),
    initial: RESET_START,
    rules: resetPasswordRules,
    secret: ["password"],
    serverCodes: resetPasswordServerCodes,
    onSubmit: (values: ResetPasswordValues) => {
      const typed = values.custom ? values.password : "";
      return resetUserPassword(user.id, typed ? { password: typed, temporary: values.temporary } : { temporary: values.temporary });
    },
    onSuccess: (answer, values) => setResult({ ...resetOutcome(answer, values.custom ? values.password : ""), temporary: values.temporary }),
  });
  if (result) {
    return (
      <Dialog open title={`New password for ${user.name}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="stack">
          {result.shown ? <CopyField text={result.shown} label="Temporary password" /> : null}
          <p className="access-dialog-note">{result.note}</p>
          {result.temporary ? <p className="access-dialog-note">They choose their own password the next time they sign in.</p> : null}
        </div>
      </Dialog>
    );
  }
  return (
    <FormDialog form={form} title={`Reset ${user.name}'s password`} submit="Reset password" onClose={onClose} className="stack">
      <p className="access-dialog-note">
        Their current password stops working. Their passkeys keep working. The server makes a new password unless you type one.
      </p>
      <CheckboxField name="custom" label="Type the new password myself" />
      {form.values.custom ? <TextField name="password" label="New password" hint="At least 8 characters." mono autoFocus autoComplete="off" spellCheck={false} autoCapitalize="off" /> : null}
      <CheckboxField name="temporary" label="Ask them to choose a new password when they sign in" />
    </FormDialog>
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
