import "./passwords.css";

import { useState } from "react";

import { ApiError, api } from "../../api/client";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Field, Input, PageHeader, Spinner } from "../../ui";
import { BiometricUnlockButton } from "./BiometricControls";
import { VaultError } from "./bitwarden";
import { deviceId, newVaultApi, setVault, useVault } from "./session";
import { type UnlockKey, VaultSession, WrongPasswordError } from "./vault";
import { VaultView } from "./VaultView";

/** What `GET /api/v1/passwords/status` answers. */
export interface PasswordsStatus {
  email: string;
  account: "none" | "invited" | "registered" | "disabled";
  shared_org_id: string | null;
  in_shared: boolean;
  can_admin: boolean;
  /** Whether this person is an owner or admin of Shared in the vault, so can let others in. */
  shared_admin?: boolean;
}

const MIN_MASTER = 12;
const DEVICE_NAME = "Omegastar Zero";

function problem(error: unknown): string {
  if (error instanceof WrongPasswordError) return error.message;
  if (error instanceof ApiError || error instanceof VaultError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

async function unlock(email: string, password: string): Promise<void> {
  setVault(await VaultSession.unlock(newVaultApi(), email, password, { deviceId: deviceId(), deviceName: DEVICE_NAME }));
}

async function unlockWithKey(email: string, key: UnlockKey): Promise<void> {
  setVault(await VaultSession.unlockWithKey(newVaultApi(), email, key, { deviceId: deviceId(), deviceName: DEVICE_NAME }));
}

function SetupForm({ status, onDone }: { status: PasswordsStatus; onDone: () => void }) {
  const { me } = useSession();
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tooShort = password.length > 0 && password.length < MIN_MASTER;
  const mismatch = again.length > 0 && again !== password;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (status.account === "none") await api.post("/api/v1/passwords/enroll");
      await VaultSession.register(newVaultApi(), status.email, me.name || status.email, password);
      await unlock(status.email, password);
      onDone();
    } catch (caught) {
      setError(problem(caught));
      setBusy(false);
    }
  };
  return (
    <form
      className="pw-gate"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h2>Set up your vault</h2>
      <p className="pw-muted">
        Choose a master password for {status.email}. It encrypts your vault on this device and never reaches the server, so nobody
        can reset it for you.
      </p>
      <Field label="Master password" error={tooShort ? `Use at least ${MIN_MASTER} characters.` : undefined}>
        <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      </Field>
      <Field label="Repeat it" error={mismatch ? "The two passwords differ." : (error ?? undefined)}>
        <Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      <Button type="submit" variant="primary" busy={busy} disabled={password.length < MIN_MASTER || again !== password}>
        Create vault
      </Button>
    </form>
  );
}

function UnlockForm({ email }: { email: string }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await unlock(email, password);
    } catch (caught) {
      setError(problem(caught));
      setBusy(false);
    }
  };
  return (
    <form
      className="pw-gate"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h2>Unlock your vault</h2>
      <BiometricUnlockButton email={email} onKey={(key) => unlockWithKey(email, key)} />
      <p className="pw-muted">Enter the master password for {email}.</p>
      <Field label="Master password" error={error ?? undefined}>
        <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      </Field>
      <Button type="submit" variant="primary" icon="lock" busy={busy} disabled={!password}>
        Unlock
      </Button>
    </form>
  );
}

/** Passwords: a personal vault for everyone and the Shared vault, end-to-end encrypted the Bitwarden way. */
export default function Passwords() {
  const status = useLoad(() => api.get<PasswordsStatus>("/api/v1/passwords/status"), "status");
  const vault = useVault();
  let body;
  if (status.loading && !status.data) {
    body = <Spinner />;
  } else if (status.error?.code === "vault_not_configured") {
    body = <EmptyState icon="key" title="The password vault is not set up on this server yet" body="An admin finishes it in setup." />;
  } else if (status.error || !status.data) {
    body = (
      <EmptyState
        icon="key"
        title="The vault did not answer"
        body={status.error?.message}
        action={<Button onClick={status.reload}>Try again</Button>}
      />
    );
  } else if (status.data.account === "disabled") {
    body = <EmptyState icon="lock" title="Your vault is turned off" body="Ask an admin to turn it back on." />;
  } else if (status.data.account !== "registered") {
    body = <SetupForm status={status.data} onDone={status.reload} />;
  } else if (!vault) {
    body = <UnlockForm email={status.data.email} />;
  } else {
    return <VaultView vault={vault} status={status.data} onStatusChange={status.reload} />;
  }
  return (
    <section className="pw">
      <PageHeader title="Passwords" />
      {body}
    </section>
  );
}
