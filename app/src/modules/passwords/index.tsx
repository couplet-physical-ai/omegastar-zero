import "./passwords.css";

import { api } from "../../api/client";
import { useSession } from "../../shell/session";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Form, ModuleNotReady, PageHeader, SecretField, Spinner, SubmitButton, useForm } from "../../ui";
import { BiometricUnlockButton } from "./BiometricControls";
import { masterServerCodes, MIN_MASTER, setupRules, type SetupValues, unlockRules, type UnlockValues } from "./rules";
import { deviceId, newVaultApi, setVault, useVault } from "./session";
import { type UnlockKey, VaultSession } from "./vault";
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

const DEVICE_NAME = "Omegastar Zero";

async function unlock(email: string, password: string): Promise<void> {
  setVault(await VaultSession.unlock(newVaultApi(), email, password, { deviceId: deviceId(), deviceName: DEVICE_NAME }));
}

async function unlockWithKey(email: string, key: UnlockKey): Promise<void> {
  setVault(await VaultSession.unlockWithKey(newVaultApi(), email, key, { deviceId: deviceId(), deviceName: DEVICE_NAME }));
}

function SetupForm({ status, onDone }: { status: PasswordsStatus; onDone: () => void }) {
  const { me } = useSession();
  const form = useForm({
    // Master passwords are secrets, so these forms keep no draft.
    formKey: null,
    initial: { masterPassword: "", repeatPassword: "" },
    rules: setupRules,
    secret: ["masterPassword", "repeatPassword"],
    onSubmit: async (values: SetupValues) => {
      if (status.account === "none") await api.post("/api/v1/passwords/enroll");
      await VaultSession.register(newVaultApi(), status.email, me.name || status.email, values.masterPassword);
      await unlock(status.email, values.masterPassword);
    },
    onSuccess: onDone,
  });
  return (
    <Form form={form} className="pw-gate" aria-label="Set up your vault">
      <h2>Set up your vault</h2>
      <p className="pw-muted">
        Choose a master password for {status.email}. It encrypts your vault on this device and never reaches the server, so nobody
        can reset it for you.
      </p>
      <SecretField name="masterPassword" label="Master password" hint={`At least ${MIN_MASTER} characters.`} autoFocus />
      <SecretField name="repeatPassword" label="Repeat it" />
      <SubmitButton>Create vault</SubmitButton>
    </Form>
  );
}

function UnlockForm({ email }: { email: string }) {
  const form = useForm({
    formKey: null,
    initial: { masterPassword: "" },
    rules: unlockRules,
    secret: ["masterPassword"],
    serverCodes: masterServerCodes,
    onSubmit: (values: UnlockValues) => unlock(email, values.masterPassword),
  });
  return (
    <Form form={form} className="pw-gate" aria-label="Unlock your vault">
      <h2>Unlock your vault</h2>
      <BiometricUnlockButton email={email} onKey={(key) => unlockWithKey(email, key)} />
      <p className="pw-muted">Enter the master password for {email}.</p>
      <SecretField name="masterPassword" label="Master password" autoComplete="current-password" autoFocus />
      <SubmitButton icon="lock">Unlock</SubmitButton>
    </Form>
  );
}

/** Passwords: a personal vault for everyone and the Shared vault, end-to-end encrypted the Bitwarden way. */
export default function Passwords() {
  const status = useLoad(() => api.get<PasswordsStatus>("/api/v1/passwords/status"), "status");
  const vault = useVault();
  const { isAdmin } = useSession();
  let body;
  if (status.loading && !status.data) {
    body = <Spinner />;
  } else if (status.error?.code === "vault_not_configured") {
    return (
      <ModuleNotReady
        title="Passwords"
        about="Your own vault and the Shared vault, encrypted end to end."
        icon="lock"
        className="pw"
        state="not_installed"
        admin={isAdmin}
        note={isAdmin ? "The vault is installed with the server's setup. Finish the setup to turn it on." : undefined}
      />
    );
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
