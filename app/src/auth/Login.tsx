import { type FormEvent, useState } from "react";

import { asProviders, type HandoffMethod, type LoginAnswer, passkeyStartPath } from "../api/auth";
import { api, ApiError } from "../api/client";
import { inTauri } from "../api/tauri";
import { errorText } from "../setup/screens";
import { Logo, MarkBackdrop } from "../shell/Logo";
import { Button, Field, Input, Spinner } from "../ui";
import { type HandoffState, useHandoff } from "./handoff";
import "./login.css";

export interface Providers {
  password: boolean;
  google: boolean;
  /** Offered once the server has an active domain; older servers leave it out. */
  passkey?: boolean;
}

export interface LoginProps {
  providers: Providers;
  /** Runs with the login answer once the server accepted the sign-in. */
  onSignedIn: (answer: LoginAnswer) => Promise<void>;
  /** Shown on the desktop, to pair with another server. */
  onSwitchServer?: () => void;
  /** Where Google sign-in starts in the web build; null hides it there.
   *  The desktop and phone apps sign in to Google through the system browser instead. */
  googleUrl: string | null;
  /** True in the desktop and phone apps, where passkeys and Google run in the system browser. */
  native?: boolean;
}

/** The server this sign-in goes to, so nobody signs in to the wrong one. */
function serverHost(): string {
  try {
    return new URL(api.url("/"), window.location.href).host;
  } catch {
    return window.location.host;
  }
}

/** The sign-in methods to show, in order: passkey first when offered, then Google, then the password form. */
export function signInMethods(providers: Providers, native: boolean, googleUrl: string | null) {
  const offered = asProviders(providers);
  const google = offered.google && (native || Boolean(googleUrl));
  return { passkey: offered.passkey, google, password: offered.password, none: !offered.passkey && !google && !offered.password };
}

const METHOD_NAME: Record<HandoffMethod, string> = { passkey: "a passkey", google: "Google" };

/** What went wrong when a browser sign-in came back with `?login_error=<code>`. */
export function loginErrorText(code: string): string {
  if (code === "passkeys_unavailable") return "Passkeys work once the server has a domain. Sign in with your password.";
  if (code === "access_denied") return "Sign-in was cancelled.";
  return "Sign-in did not finish. Try again.";
}

/** Reads `?login_error=` once and drops it from the address, so a reload does not show it again. */
function takeLoginError(): string {
  if (typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  const code = url.searchParams.get("login_error");
  if (!code) return "";
  url.searchParams.delete("login_error");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return loginErrorText(code);
}

const needsNewPassword = (failure: unknown): boolean => failure instanceof ApiError && failure.code === "password_change_required";

function Waiting({ state, onReopen, onCancel }: { state: Extract<HandoffState, { phase: "starting" | "waiting" }>; onReopen: () => void; onCancel: () => void }) {
  return (
    <section className="login__handoff" aria-live="polite" aria-labelledby="login-handoff-title">
      <h2 id="login-handoff-title" className="login__handoff-title">
        Finish in your browser
      </h2>
      <p className="login__handoff-text">
        {state.phase === "starting"
          ? "Opening your browser…"
          : `Your browser opened to sign in with ${METHOD_NAME[state.method]}. Come back here once it says you are signed in.`}
      </p>
      <p className="login__handoff-wait">
        <Spinner size={14} label="Waiting" /> Waiting for the browser
      </p>
      <div className="login__handoff-actions">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button onClick={onReopen} disabled={state.phase !== "waiting"}>
          Open the browser again
        </Button>
      </div>
    </section>
  );
}

export function Login({ providers, onSignedIn, onSwitchServer, googleUrl, native = inTauri() }: LoginProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [returned] = useState(takeLoginError);
  const [temporary, setTemporary] = useState(false);
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const handoff = useHandoff(onSignedIn);
  const methods = signInMethods(providers, native, googleUrl);
  const mismatch = temporary && confirm.length > 0 && next !== confirm;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = temporary ? { email: email.trim(), password, new_password: next } : { email: email.trim(), password };
      const answer = await api.post<LoginAnswer>("/api/auth/login", body);
      await onSignedIn(answer ?? {});
    } catch (failure) {
      if (!temporary && needsNewPassword(failure)) setTemporary(true);
      else setError(errorText(failure));
      setBusy(false);
    }
  };
  const withPasskey = () => {
    if (native) void handoff.start("passkey");
    else window.location.assign(passkeyStartPath(`${window.location.pathname}${window.location.search}`));
  };
  const withGoogle = () => {
    if (native) void handoff.start("google");
    else if (googleUrl) window.location.assign(googleUrl);
  };
  const waiting = handoff.state.phase === "starting" || handoff.state.phase === "waiting" ? handoff.state : null;
  const failed = handoff.state.phase === "failed" ? handoff.state.message : returned;
  const quick = methods.passkey || methods.google;
  return (
    <main className="login moment">
      <MarkBackdrop />
      <div className="login__card">
        <div className="login__brand">
          <Logo size={48} />
        </div>
        <h1 className="login__title">Sign in to Omegastar Zero</h1>
        <p className="login__server">{serverHost()}</p>
        {waiting ? (
          <Waiting state={waiting} onReopen={handoff.reopen} onCancel={handoff.cancel} />
        ) : temporary ? (
          <form className="stack" onSubmit={submit} aria-labelledby="login-new-title">
            <h2 id="login-new-title" className="login__handoff-title">
              Choose a new password
            </h2>
            <p className="login__handoff-text">Your password was reset. Choose your own to finish signing in as {email.trim()}.</p>
            <Field label="New password" hint="At least 8 characters.">
              {(id) => (
                <Input id={id} type="password" autoComplete="new-password" autoFocus value={next} onChange={(event) => setNext(event.target.value)} />
              )}
            </Field>
            <Field label="Confirm new password" error={mismatch ? "The passwords do not match." : error || undefined}>
              {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} />}
            </Field>
            <Button className="login__wide" variant="primary" type="submit" busy={busy} disabled={next.length < 8 || next !== confirm}>
              Save and sign in
            </Button>
            <Button
              className="login__wide"
              variant="ghost"
              onClick={() => {
                setTemporary(false);
                setNext("");
                setConfirm("");
                setError("");
              }}
            >
              Back
            </Button>
          </form>
        ) : (
          <>
            {methods.passkey ? (
              <Button className="login__wide" variant="primary" icon="key" onClick={withPasskey}>
                Sign in with a passkey
              </Button>
            ) : null}
            {methods.google ? (
              <Button className="login__wide" icon="globe" onClick={withGoogle}>
                Continue with Google
              </Button>
            ) : null}
            {failed ? (
              <p className="login__error" role="alert">
                {failed}
              </p>
            ) : null}
            {quick && methods.password ? <div className="login__or">or with a password</div> : null}
            {methods.password ? (
              <form className="stack" onSubmit={submit}>
                <Field label="Email">
                  {(id) => (
                    <Input
                      id={id}
                      type="email"
                      autoComplete="username"
                      autoFocus={!methods.passkey}
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                    />
                  )}
                </Field>
                <Field label="Password" error={error || undefined}>
                  {(id) => (
                    <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
                  )}
                </Field>
                <Button
                  className="login__wide"
                  variant={methods.passkey ? "default" : "primary"}
                  type="submit"
                  busy={busy}
                  disabled={!email.trim() || !password}
                >
                  Sign in
                </Button>
              </form>
            ) : null}
            {methods.none ? <p className="muted">This server has no sign-in method turned on.</p> : null}
          </>
        )}
        {onSwitchServer && !waiting ? (
          <Button className="login__switch" variant="ghost" size="sm" onClick={onSwitchServer}>
            Use another server
          </Button>
        ) : null}
      </div>
    </main>
  );
}
