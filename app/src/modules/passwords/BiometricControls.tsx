import { useCallback, useEffect, useMemo, useState } from "react";

import { haptic } from "../../mobile/native";
import { Button, Dialog, Form, IconButton, SecretField, StatusDot, SubmitButton, useForm } from "../../ui";
import { biometricUnlock, biometryLabel } from "./biometric";
import { masterServerCodes, unlockRules, type UnlockValues } from "./rules";
import { deviceId, newVaultApi } from "./session";
import { type UnlockKey, VaultSession, WrongPasswordError } from "./vault";

const DEVICE_NAME = "Omegastar Zero";

const problem = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * On the unlock screen when Face ID unlock is on.
 * It asks for Face ID once on arrival, and again on the button.
 * A changed master password turns it off.
 */
export function BiometricUnlockButton({ email, onKey }: { email: string; onKey: (key: UnlockKey) => Promise<void> }) {
  const bio = useMemo(() => biometricUnlock(), []);
  const [label, setLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async () => {
      if (!bio) return;
      setBusy(true);
      setError(null);
      // The system prompt takes the screen; a focused password field would also raise the keyboard.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const outcome = await bio.read(email, "Unlock Passwords");
      if (outcome.kind === "key") {
        try {
          await onKey(outcome.key);
          haptic("success");
        } catch (failure) {
          if (failure instanceof WrongPasswordError) {
            await bio.disable(email).catch(() => undefined);
            setLabel(null);
            setError("The master password changed, so Face ID unlock is off. Enter the new one.");
          } else {
            setError(problem(failure));
          }
        }
      } else if (outcome.kind === "missing") {
        setLabel(null);
      } else if (outcome.kind === "failed") {
        setError(outcome.message);
      }
      setBusy(false);
    },
    [bio, email, onKey],
  );
  useEffect(() => {
    if (!bio) return undefined;
    let live = true;
    void (async () => {
      const state = await bio.state();
      if (!state || !(await bio.enabled(email)) || !live) return;
      setLabel(biometryLabel(state.kind));
      await run();
    })();
    return () => {
      live = false;
    };
  }, [bio, email, run]);
  if (!label) return error ? <StatusDot tone="warn" label={error} /> : null;
  return (
    <div className="pw-bio">
      <Button variant="primary" icon="lock" busy={busy} onClick={() => void run()}>
        Unlock with {label}
      </Button>
      {error ? <StatusDot tone="error" label={error} /> : null}
      <span className="pw-muted">or enter your master password.</span>
    </div>
  );
}

/** In the unlocked vault on the iPhone: turns Face ID unlock on (after the master password) or off. */
export function BiometricSwitch({ email }: { email: string }) {
  const bio = useMemo(() => biometricUnlock(), []);
  const [label, setLabel] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The master password is a secret, so this form keeps no draft.
  const form = useForm({
    formKey: null,
    initial: { masterPassword: "" },
    rules: unlockRules,
    serverCodes: masterServerCodes,
    afterSuccess: "reset",
    onSubmit: async (values: UnlockValues) => {
      if (!bio) return;
      // Close the keyboard first: when the Face ID sheet hands focus back to the password field, iOS opens
      // its AutoFill sheet over the dialog.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const api = newVaultApi();
      const key = await VaultSession.unlockKey(api, email, values.masterPassword);
      const check = await VaultSession.unlockWithKey(api, email, key, { deviceId: deviceId(), deviceName: DEVICE_NAME });
      check.lock();
      await bio.enable(email, key);
    },
    onSuccess: () => {
      setEnabled(true);
      haptic("success");
      setOpen(false);
      setError(null);
    },
  });
  useEffect(() => {
    if (!bio) return undefined;
    let live = true;
    void (async () => {
      const state = await bio.state();
      const on = await bio.enabled(email);
      if (!live || !state) return;
      setLabel(biometryLabel(state.kind));
      setEnabled(on);
    })();
    return () => {
      live = false;
    };
  }, [bio, email]);
  if (!bio || !label) return null;
  const close = () => {
    setOpen(false);
    form.discard();
    setError(null);
  };
  const turnOff = async () => {
    setBusy(true);
    try {
      await bio.disable(email);
      setEnabled(false);
      close();
    } catch (failure) {
      setError(problem(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <IconButton icon="shield" label={`${label} unlock: ${enabled ? "on" : "off"}`} onClick={() => setOpen(true)} />
      <Dialog
        open={open}
        onClose={close}
        title={`Unlock with ${label}`}
        footer={
          enabled ? (
            <Button busy={busy} onClick={() => void turnOff()}>
              Turn off
            </Button>
          ) : (
            <SubmitButton form={form}>Turn on</SubmitButton>
          )
        }
      >
        {enabled ? (
          <>
            <StatusDot tone="ok" label="On for this iPhone" />
            <p className="pw-muted">{label} opens your vault here. The key stays in this iPhone's keychain and never leaves it.</p>
            {error ? <StatusDot tone="error" label={error} /> : null}
          </>
        ) : (
          <Form form={form} aria-label={`Unlock with ${label}`}>
            <p className="pw-muted">
              Open your vault with {label} on this iPhone. Your vault key goes into the keychain, where only {label} or the passcode can read
              it. Confirm with your master password.
            </p>
            <SecretField name="masterPassword" label="Master password" autoComplete="current-password" />
          </Form>
        )}
      </Dialog>
    </>
  );
}
