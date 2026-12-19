// The Passwords forms' field rules. `server/src/modules/vault` checks none of these fields:
// it proxies the vault (`proxy.ts`), and item fields reach it end-to-end encrypted.
// The master password never leaves the device, so its length floor is this page's own.
// A wrong master password is `WrongPasswordError` in `vault.ts`.
import type { FormRules } from "../../ui";
import type { ItemKind } from "./vault";

export const MIN_MASTER = 12;

export interface SetupValues {
  masterPassword: string;
  repeatPassword: string;
}

export interface UnlockValues {
  masterPassword: string;
}

export interface ItemValues {
  kind: ItemKind;
  name: string;
  username: string;
  password: string;
  websites: string;
  notes: string;
  collectionId: string;
}

/** The item fields that never go into a draft: the password and the private notes. */
export const ITEM_SECRETS = ["password", "notes"] as const;

export const setupRules: FormRules<SetupValues> = {
  masterPassword: { label: "Master password", required: true, minLength: MIN_MASTER },
  repeatPassword: {
    label: "Repeat it",
    required: true,
    check: (value, values) => (value !== values.masterPassword ? "The two passwords differ." : null),
  },
};

export const unlockRules: FormRules<UnlockValues> = {
  masterPassword: { label: "Master password", required: true },
};

export const itemRules: FormRules<ItemValues> = {
  name: { label: "Name", required: true },
};

export const collectionRules: FormRules<{ name: string }> = {
  name: { label: "Name", required: true },
};

/** A wrong master password shows on its field. */
export const masterServerCodes = { wrong_password: "masterPassword" } as const;
