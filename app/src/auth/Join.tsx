import { type FormEvent, useEffect, useState } from "react";

import { loadProviders, type LoginAnswer } from "../api/auth";
import { api, ApiError } from "../api/client";
import { registerPasskey } from "../api/security";
import { errorText } from "../setup/screens";
import { Logo, MarkBackdrop } from "../shell/Logo";
import { Button, Field, Input, Spinner } from "../ui";
import "./login.css";

/** `POST /api/v1/people/invites/open`: what the invite page shows. `password` is the link's one-time password. */
export interface InviteView {
  name: string;
  email: string;
  email_editable: boolean;
  expires_at: string;
  server: string;
  invited_by: string | null;
  password: string;
}

/** The token of an invite link, `/join/<token>`, or null for any other path. */
export function joinToken(pathname: string): string | null {
  const match = /^\/join\/([A-Za-z0-9_-]{16,})\/?$/.exec(pathname);
  return match?.[1] ?? null;
}

/** What to say when an invite link cannot be used: used, expired, revoked or unknown, from the server's error code. */
export function linkProblem(failure: unknown): { title: string; text: string } {
  const code = failure instanceof ApiError ? failure.code : "";
  if (code === "invite_used") return { title: "This invite link was already used", text: "Sign in with your email and the password you chose." };
  if (code === "invite_expired") return { title: "This invite link expired", text: "Ask the person who invited you for a new link." };
  if (code === "invite_revoked") return { title: "This invite link no longer works", text: "It was replaced or withdrawn. Ask the person who invited you for a new link." };
  if (failure instanceof ApiError && failure.status === 404) return { title: "This invite link is not valid", text: "Check that you opened the whole link, or ask for a new one." };
  return { title: "The invite could not be opened", text: errorText(failure) };
}

type Stage =
  | { kind: "loading" }
  | { kind: "problem"; title: string; text: string }
  | { kind: "welcome"; view: InviteView }
  | { kind: "password"; view: InviteView; email: string }
  | { kind: "passkey" };

const ACCEPT = "/api/v1/people/invites/accept";
const needsNewPassword = (failure: unknown): boolean => failure instanceof ApiError && failure.code === "password_change_required";

/** Drops the token from the address bar once it is used, so it does not stay in the history. */
function forgetToken() {
  window.history.replaceState(window.history.state, "", "/join");
}

/** The first-time page an invite link opens: confirm the email, choose a password, optionally add a passkey. */
export function JoinPage({ token }: { token: string }) {
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [email, setEmail] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    api.post<InviteView>("/api/v1/people/invites/open", { token }).then(
      (view) => {
        if (cancelled) return;
        setEmail(view.email);
        setStage({ kind: "welcome", view });
      },
      (failure: unknown) => {
        if (!cancelled) setStage({ kind: "problem", ...linkProblem(failure) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [token]);

  const fail = (failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 410) setStage({ kind: "problem", ...linkProblem(failure) });
    else setError(errorText(failure));
    setBusy(false);
  };

  const proceed = async (event: FormEvent) => {
    event.preventDefault();
    if (stage.kind !== "welcome") return;
    const chosen = email.trim();
    setBusy(true);
    setError("");
    try {
      await api.post<LoginAnswer>(ACCEPT, { token, password: stage.view.password, email: chosen });
      setStage({ kind: "passkey" });
    } catch (failure) {
      if (needsNewPassword(failure)) {
        setStage({ kind: "password", view: stage.view, email: chosen });
        setBusy(false);
      } else {
        fail(failure);
      }
    }
  };

  const finish = async (event: FormEvent) => {
    event.preventDefault();
    if (stage.kind !== "password") return;
    setBusy(true);
    setError("");
    try {
      await api.post<LoginAnswer>(ACCEPT, { token, password: stage.view.password, email: stage.email, new_password: next });
      forgetToken();
      const providers = await loadProviders().catch(() => null);
      if (providers?.passkey) setStage({ kind: "passkey" });
      else window.location.assign("/");
    } catch (failure) {
      fail(failure);
    }
  };

  const addPasskey = async () => {
    setBusy(true);
    setError("");
    try {
      const { url } = await registerPasskey("/");
      window.location.assign(url);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };

  const mismatch = confirm.length > 0 && next !== confirm;
  return (
    <main className="login moment">
      <MarkBackdrop />
      <div className="login__card">
        <div className="login__brand">
          <Logo size={48} />
        </div>
        {stage.kind === "loading" ? (
          <p className="login__handoff-wait">
            <Spinner size={14} label="Opening the invite" /> Opening your invite
          </p>
        ) : null}
        {stage.kind === "problem" ? (
          <section className="login__handoff" aria-labelledby="join-problem">
            <h1 id="join-problem" className="login__title">
              {stage.title}
            </h1>
            <p className="login__handoff-text">{stage.text}</p>
            <Button className="login__wide" onClick={() => window.location.assign("/")}>
              Go to sign-in
            </Button>
          </section>
        ) : null}
        {stage.kind === "welcome" ? (
          <form className="stack" onSubmit={(event) => void proceed(event)} aria-labelledby="join-title">
            <h1 id="join-title" className="login__title">
              You&apos;ve been invited to {stage.view.server}
            </h1>
            <p className="login__handoff-text">
              {stage.view.invited_by ? `${stage.view.invited_by} added you as ${stage.view.name}.` : `You were added as ${stage.view.name}.`} Continue to choose
              your own password.
            </p>
            <Field label="Email" hint={stage.view.email_editable ? "You can use another address if this one is not yours." : undefined}>
              {(id) => (
                <Input
                  id={id}
                  type="email"
                  autoComplete="username"
                  readOnly={!stage.view.email_editable}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              )}
            </Field>
            <input type="hidden" name="password" value={stage.view.password} />
            {error ? (
              <p className="login__error" role="alert">
                {error}
              </p>
            ) : null}
            <Button className="login__wide" variant="primary" type="submit" busy={busy} disabled={!email.trim()}>
              Continue
            </Button>
          </form>
        ) : null}
        {stage.kind === "password" ? (
          <form className="stack" onSubmit={(event) => void finish(event)} aria-labelledby="join-password">
            <h1 id="join-password" className="login__title">
              Choose your password
            </h1>
            <p className="login__handoff-text">You will sign in to {stage.view.server} as {stage.email} with it.</p>
            <input type="email" name="email" autoComplete="username" value={stage.email} readOnly hidden />
            <Field label="New password" hint="At least 8 characters.">
              {(id) => <Input id={id} type="password" autoComplete="new-password" autoFocus value={next} onChange={(event) => setNext(event.target.value)} />}
            </Field>
            <Field label="Confirm new password" error={mismatch ? "The passwords do not match." : error || undefined}>
              {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} />}
            </Field>
            <Button className="login__wide" variant="primary" type="submit" busy={busy} disabled={next.length < 8 || next !== confirm}>
              Save and sign in
            </Button>
          </form>
        ) : null}
        {stage.kind === "passkey" ? (
          <section className="login__handoff" aria-labelledby="join-passkey">
            <h1 id="join-passkey" className="login__title">
              You&apos;re in
            </h1>
            <p className="login__handoff-text">Add a passkey to sign in next time with your fingerprint, face or device PIN instead of the password.</p>
            {error ? (
              <p className="login__error" role="alert">
                {error}
              </p>
            ) : null}
            <Button className="login__wide" variant="primary" icon="key" busy={busy} onClick={() => void addPasskey()}>
              Add a passkey
            </Button>
            <Button className="login__wide" variant="ghost" onClick={() => window.location.assign("/")}>
              Not now
            </Button>
          </section>
        ) : null}
      </div>
    </main>
  );
}
