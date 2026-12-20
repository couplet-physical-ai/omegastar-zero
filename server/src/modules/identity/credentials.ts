//! A user's sign-in credentials in Keycloak: the password, passkeys and linked identity providers.
//! The Keycloak calls of credentials.rs (`impl Keycloak`) live on the `Keycloak` class in kc.ts.

import { z } from "zod";

import { OmzError, timestampFromMicros } from "../../core/index.ts";

/// Keycloak's credential type of a password.
export const PASSWORD = "password";
/// Keycloak's credential type of a passkey: a discoverable WebAuthn credential that signs in alone.
export const PASSKEY = "webauthn-passwordless";
export const UPDATE_PASSWORD = "UPDATE_PASSWORD";
/// The longest passkey name.
export const MAX_LABEL = 100;

/// A credential as Keycloak lists it (wire: `id`, `type`, `userLabel`, `createdDate`).
export interface CredentialRep {
  id: string;
  /// Keycloak's `type`.
  kind: string;
  userLabel: string | undefined;
  /// Milliseconds since the epoch.
  createdDate: number | undefined;
}

const U64_MAX = 18_446_744_073_709_551_615n;
const I64_MIN = -9_223_372_036_854_775_808n;
const I64_MAX = 9_223_372_036_854_775_807n;

/// An integer core's `parseJson` kept exact as raw JSON text (beyond 2^53).
const RawInteger = z
  .custom<{ rawJSON: string }>((value) => typeof value === "object" && value !== null && JSON.isRawJSON(value))
  .refine((value) => /^-?\d+$/.test(value.rawJSON), "expected an integer");

/// Core's `parseJson` decodes JSON numbers for Rust `u64` or `i64` fields.
/// An integer in range is accepted. Raw big integers beyond 2^53 come back as the nearest double.
/// Floats such as core's `F64` values `1.0` and `1.5` are refused. Integers out of range are refused.
export function jsonInteger(kind: "u64" | "i64") {
  return z
    .union([z.int(), RawInteger])
    .transform((value) => (typeof value === "number" ? BigInt(value) : BigInt(value.rawJSON)))
    .pipe(
      z
        .bigint()
        .min(kind === "u64" ? 0n : I64_MIN)
        .max(kind === "u64" ? U64_MAX : I64_MAX),
    )
    .transform(Number);
}

/// A credential as Keycloak lists it: `id` and `type` required, `userLabel` and `createdDate` (an `i64`)
/// absent or null for none.
const CredentialRepSchema = z.object({
  id: z.string(),
  type: z.string(),
  userLabel: z.string().nullish(),
  createdDate: jsonInteger("i64").nullish(),
});

/// Decodes a Keycloak credential representation; throws zod's error on a missing or mistyped field.
export function credentialRep(value: unknown): CredentialRep {
  const rep = CredentialRepSchema.parse(value);
  return {
    id: rep.id,
    kind: rep.type,
    userLabel: rep.userLabel ?? undefined,
    createdDate: rep.createdDate ?? undefined,
  };
}

/// A passkey as its owner sees it (wire fields in serde order; options are `null`).
export interface Passkey {
  id: string;
  label: string;
  created_at: string | null;
  /// Always null: Keycloak does not record when a passkey was last used.
  last_used_at: string | null;
}

export const Passkey = {
  /// `impl From<&CredentialRep> for Passkey`.
  from(rep: CredentialRep): Passkey {
    return {
      id: rep.id,
      label: rep.userLabel ?? "Passkey",
      created_at: rep.createdDate === undefined ? null : (fromTimestampMillis(rep.createdDate) ?? null),
      last_used_at: null,
    };
  },
};

/// The first and last instants chrono's `DateTime<Utc>` holds, in milliseconds since the epoch.
const MIN_MILLIS = Date.UTC(-262143, 0, 1);
const MAX_MILLIS = Date.UTC(262142, 11, 31, 23, 59, 59, 999);

/// `DateTime::from_timestamp_millis` as chrono serializes it, or `undefined` outside chrono's range.
function fromTimestampMillis(millis: number): string | undefined {
  if (millis < MIN_MILLIS || millis > MAX_MILLIS) return undefined;
  return timestampFromMicros(BigInt(millis) * 1000n);
}

/// How a person can sign in, from their credentials and linked providers.
export class WaysIn {
  constructor(
    public password: boolean,
    public passkeys: CredentialRep[],
    /// Linked identity providers that are switched on, such as Google.
    public providers: number,
  ) {}

  static of(credentials: CredentialRep[], providers: number): WaysIn {
    return new WaysIn(
      credentials.some((c) => c.kind === PASSWORD),
      credentials.filter((c) => c.kind === PASSKEY),
      providers,
    );
  }

  /// The passkey `id`; throws `not_found` when the person has no such passkey.
  passkey(id: string): CredentialRep {
    const found = this.passkeys.find((p) => p.id === id);
    if (found === undefined) throw OmzError.notFound("passkey");
    return found;
  }

  /// Returns when removing passkey `id` still leaves a password, another passkey or a linked provider.
  checkPasskeyRemoval(id: string): void {
    this.passkey(id);
    const others = this.passkeys.filter((p) => p.id !== id).length;
    if (this.password || others > 0 || this.providers > 0) return;
    throw OmzError.conflict(
      "last_credential",
      "this is your only way to sign in; add another passkey or set a password first",
    );
  }

  /// Returns when the person can stop using a password: they have one and at least one passkey.
  checkPasswordRemoval(): void {
    if (!this.password) throw OmzError.notFound("password");
    if (this.passkeys.length === 0) {
      throw OmzError.conflict("passkey_required", "add a passkey before you stop using a password");
    }
  }
}

/// A passkey name: trimmed, 1 to [`MAX_LABEL`] characters.
export function label(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || [...trimmed].length > MAX_LABEL) {
    throw OmzError.field("invalid_label", "label", `Use 1 to ${MAX_LABEL} characters`);
  }
  return trimmed;
}

/// A new password, sent as the body field `field`, must not be blank; Keycloak's password policy checks the rest.
export function checkNewPassword(field: string, password: string): void {
  if (password.trim() === "") {
    throw OmzError.field("invalid_password", field, "A new password is required");
  }
}

/// Puts Keycloak's refusal of a password, such as one its policy does not allow, on the body field `field`.
/// Any other error comes back as it is.
export function policyRefusal<E>(field: string, error: E): E | OmzError {
  if (error instanceof OmzError && error.kind === "bad_request" && error.code === "rejected") {
    return OmzError.field("rejected", field, error.message);
  }
  return error;
}

const ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/// A password of 20 letters and digits, without ones that look alike, in groups of five.
export function generatePassword(): string {
  const bytes = new Uint8Array(20);
  try {
    crypto.getRandomValues(bytes);
  } catch (error) {
    throw OmzError.domain(
      500,
      "random_failed",
      `cannot read random bytes: ${error instanceof Error ? error.message : String(error)}`,
      "Check the server's entropy source.",
    );
  }
  const chars = [...bytes].map((byte) => ALPHABET.charAt(byte % ALPHABET.length));
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += 5) groups.push(chars.slice(i, i + 5).join(""));
  return groups.join("-");
}

/// Whether `actions` is only `UPDATE_PASSWORD`, the one action the server can finish for the user.
export function onlyPasswordChange(actions: string[]): boolean {
  return actions.length > 0 && actions.every((a) => a === UPDATE_PASSWORD);
}
