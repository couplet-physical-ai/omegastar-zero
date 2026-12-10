import { type FormEvent, useState } from "react";

import { api } from "../api/client";
import { errorText } from "../setup/screens";
import { Logo, MarkBackdrop } from "../shell/Logo";
import { Button, Field, Input } from "../ui";

export interface Providers {
  password: boolean;
  google: boolean;
}

export interface LoginProps {
  providers: Providers;
  /** Runs with the login answer once the server accepted the password. */
  onSignedIn: (answer: { session?: string }) => Promise<void>;
  /** Shown on the desktop, to pair with another server. */
  onSwitchServer?: () => void;
  /** Where Google sign-in starts; null hides the button. */
  googleUrl: string | null;
}

/** The server this sign-in goes to, so nobody signs in to the wrong one. */
function serverHost(): string {
  try {
    return new URL(api.url("/"), window.location.href).host;
  } catch {
    return window.location.host;
  }
}

export function Login({ providers, onSignedIn, onSwitchServer, googleUrl }: LoginProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const answer = await api.post<{ session?: string }>("/api/auth/login", { email: email.trim(), password });
      await onSignedIn(answer ?? {});
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  const google = providers.google && googleUrl;
  return (
    <div className="login moment">
      <MarkBackdrop />
      <div className="login__card">
        <div className="login__brand">
          <span className="moment__tile">
            <Logo size={22} />
          </span>
        </div>
        <h1 className="login__title">Sign in to Omegastar Zero</h1>
        <p className="login__server">{serverHost()}</p>
        {google ? (
          <Button className="login__wide" icon="globe" onClick={() => window.location.assign(googleUrl)}>
            Continue with Google
          </Button>
        ) : null}
        {google && providers.password ? <div className="login__or">or</div> : null}
        {providers.password ? (
          <form className="stack" onSubmit={submit}>
            <Field label="Email">
              {(id) => <Input id={id} type="email" autoComplete="username" autoFocus value={email} onChange={(event) => setEmail(event.target.value)} />}
            </Field>
            <Field label="Password" error={error || undefined}>
              {(id) => (
                <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
              )}
            </Field>
            <Button className="login__wide" variant="primary" type="submit" busy={busy} disabled={!email.trim() || !password}>
              Sign in
            </Button>
          </form>
        ) : null}
        {!google && !providers.password ? <p className="muted">This server has no sign-in method turned on.</p> : null}
        {onSwitchServer ? (
          <Button className="login__switch" variant="ghost" size="sm" onClick={onSwitchServer}>
            Use another server
          </Button>
        ) : null}
      </div>
    </div>
  );
}
