// Face ID unlock on the iPhone.
// The vault's unlock key sits in the keychain, readable only after Face ID or the device passcode.
// It is off until the person turns it on with their master password.

import { type BiometricState, errorCode, isIos, native } from "../../mobile/native";
import { normalizeEmail } from "./crypto";
import type { UnlockKey } from "./vault";

/** The keychain entry for one person's vault on this device. */
export const keychainAccount = (email: string): string => `passwords:${normalizeEmail(email)}`;

/** What the system calls its unlock: "Face ID", "Touch ID", "Optic ID", or "passcode" without biometrics. */
export function biometryLabel(kind: BiometricState["kind"]): string {
  switch (kind) {
    case "faceID":
      return "Face ID";
    case "touchID":
      return "Touch ID";
    case "opticID":
      return "Optic ID";
    default:
      return "passcode";
  }
}

/** Reads a stored key back; anything malformed counts as nothing stored. */
export function parseUnlockKey(text: string): UnlockKey | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const { masterKey, hash } = value as Record<string, unknown>;
    return typeof masterKey === "string" && typeof hash === "string" && masterKey && hash ? { masterKey, hash } : null;
  } catch {
    return null;
  }
}

/** The keychain calls Face ID unlock needs; tests pass a fake. */
export interface Keychain {
  biometricState(): Promise<BiometricState>;
  secretStore(account: string, secret: string): Promise<void>;
  secretHas(account: string): Promise<boolean>;
  secretRead(account: string, reason: string): Promise<string>;
  secretDelete(account: string): Promise<void>;
}

export type ReadOutcome = { kind: "key"; key: UnlockKey } | { kind: "cancelled" } | { kind: "missing" } | { kind: "failed"; message: string };

export class BiometricUnlock {
  private readonly keychain: Keychain;

  constructor(keychain: Keychain) {
    this.keychain = keychain;
  }

  /** The device's biometrics, or null when it has none it can guard a secret with. */
  async state(): Promise<BiometricState | null> {
    const state = await this.keychain.biometricState().catch(() => null);
    return state?.available ? state : null;
  }

  enabled(email: string): Promise<boolean> {
    return this.keychain.secretHas(keychainAccount(email)).catch(() => false);
  }

  enable(email: string, key: UnlockKey): Promise<void> {
    return this.keychain.secretStore(keychainAccount(email), JSON.stringify(key));
  }

  disable(email: string): Promise<void> {
    return this.keychain.secretDelete(keychainAccount(email));
  }

  /** Shows the Face ID prompt and answers with the key, or why there is none. */
  async read(email: string, reason: string): Promise<ReadOutcome> {
    try {
      const key = parseUnlockKey(await this.keychain.secretRead(keychainAccount(email), reason));
      if (key) return { kind: "key", key };
      await this.disable(email).catch(() => undefined);
      return { kind: "missing" };
    } catch (error) {
      const code = errorCode(error);
      if (code === "cancelled") return { kind: "cancelled" };
      if (code === "not_found") return { kind: "missing" };
      return { kind: "failed", message: error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error) };
    }
  }
}

/** Face ID unlock in the iPhone app; null on the web and the desktop. */
export const biometricUnlock = (): BiometricUnlock | null => (isIos() ? new BiometricUnlock(native) : null);
