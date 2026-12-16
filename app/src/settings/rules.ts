// The field rules of the Settings forms and of Settings → Notifications. They mirror the server, which stays the
// source of truth; `rules.test.ts` reads the Rust files and fails when a limit here drifts from them.
// - API keys: `create_key` and `check_scopes` in `crates/omz-identity/src/http.rs` (`MAX_NAME`).
// - Passkey names: `label` in `crates/omz-identity/src/credentials.rs` (`MAX_LABEL`). New passwords:
//   `check_new_password` there and `set_password` in `crates/omz-identity/src/security.rs`; the length is the
//   app's own floor, Keycloak's policy checks the rest.
// - Domain: `valid_domain` in `crates/omz-setup/src/api.rs`, called by `check` and `set_domain` in `server_api.rs`.
// - Own certificate: `parse_custom` in `crates/omz-setup/src/tls.rs`. Google: `set_google` in `server_api.rs`.
// - Service modules: `install` in `crates/omz-services/src/http.rs`.
// - Quiet hours: `check` in `crates/omz-notify/src/quiet.rs`. Apple push: `set_apns` in
//   `crates/omz-notify/src/handlers.rs` and `Signer::new` in `crates/omz-notify/src/apns.rs`.
import { isDomainName, normalizeDomain } from "../api/server";
import type { FieldRule, FormRules } from "../ui";
import { passwordProblem } from "./credentials";
import { looksLikeCertificate, looksLikeKey } from "./domain";
import { installBody } from "./services";

export const MAX_KEY_NAME = 100;
export const MAX_PASSKEY_LABEL = 100;

export interface NewKeyValues {
  name: string;
  scopes: string[];
}

export const keyRules: FormRules<NewKeyValues> = {
  name: { label: "Name", required: true, maxLength: MAX_KEY_NAME },
  scopes: { label: "At least one scope", required: true },
};

export const keyServerCodes = { invalid_name: "name", invalid_scopes: "scopes" } as const;

export const passkeyLabel: FieldRule = { label: "Name", required: true, maxLength: MAX_PASSKEY_LABEL };

export const passkeyServerCodes = { invalid_label: "label" } as const;

export interface PasswordValues {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export const passwordSecrets = ["currentPassword", "newPassword", "confirmPassword"] as const;

/** `change` asks for the current password, as the server does once the account has one. */
export function passwordRules(mode: "change" | "set"): FormRules<PasswordValues> {
  return {
    currentPassword: { label: "Current password", required: mode === "change" },
    newPassword: {
      label: "New password",
      required: true,
      check: (value, values) => passwordProblem(String(value), "", mode === "change" ? values.currentPassword : undefined) || null,
    },
    confirmPassword: {
      label: "Confirm new password",
      required: true,
      check: (value, values) => (value !== values.newPassword ? "The two passwords do not match." : null),
    },
  };
}

export const passwordServerCodes = { wrong_password: "currentPassword", invalid_password: "newPassword", rejected: "newPassword" } as const;
export const passwordServerFields = { current: "currentPassword", new: "newPassword" } as const;

export const domainRule: FieldRule = {
  label: "Domain",
  required: true,
  check: (value) => (isDomainName(normalizeDomain(String(value))) ? null : "Enter a name such as work.example.com, without https://."),
};

export const domainServerCodes = { invalid_domain: "domain" } as const;

export interface CertificateValues {
  cert: string;
  privateKey: string;
}

export const certificateRules: FormRules<CertificateValues> = {
  cert: {
    label: "Certificate chain",
    required: true,
    check: (value) => (looksLikeCertificate(String(value)) ? null : "This does not look like a PEM certificate (-----BEGIN CERTIFICATE-----)."),
  },
  privateKey: {
    label: "Private key",
    required: true,
    check: (value) => (looksLikeKey(String(value)) ? null : "This does not look like a PEM private key (-----BEGIN PRIVATE KEY-----)."),
  },
};

export const certificateServerFields = { cert_pem: "cert", key_pem: "privateKey" } as const;
export const certificateServerCodes = { invalid_certificate: "cert", certificate_expired: "cert" } as const;

export interface GoogleValues {
  clientId: string;
  clientSecret: string;
}

export const googleRules: FormRules<GoogleValues> = {
  clientId: { label: "Client ID", required: true },
  clientSecret: { label: "Client secret", required: true },
};

export const googleServerFields = { client_id: "clientId", client_secret: "clientSecret" } as const;
export const googleServerCodes = { invalid_google_client: "clientId" } as const;

export interface InstallValues {
  source: string;
  manifest: string;
}

/** A source or a pasted manifest, not both, and a manifest that reads as a JSON object. Neither at all is caught on submit. */
export const installRules: FormRules<InstallValues> = {
  source: { check: (_value, values) => (values.manifest.trim() ? "Give a URL or image, or paste a manifest, not both." : null) },
  manifest: {
    check: (value, values) => {
      if (values.source.trim()) return null;
      const body = installBody("", String(value));
      return "error" in body ? body.error : null;
    },
  },
};

/** Install refusals about the manifest, shown on the field that gave it: the source, or the pasted manifest. */
export const installManifestCodes: readonly string[] = ["invalid_manifest", "module_exists"];

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Whether `HH:MM` is a time of day, as `clock` in `quiet.rs` reads it. */
export const isClock = (value: string): boolean => CLOCK.test(value);

/** Whether the browser knows `zone` as an IANA time zone, as `TimeZone::get` does on the server. */
export function isTimeZone(zone: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: zone }));
  } catch {
    return false;
  }
}

export interface QuietValues {
  start: string;
  end: string;
  tz: string;
}

const clock = (label: string): FieldRule => ({ label, required: true, pattern: CLOCK, message: "Enter a time such as 22:00." });

export const quietRules: FormRules<QuietValues> = {
  start: clock("From"),
  end: clock("Until"),
  tz: { label: "Time zone", required: true, check: (value) => (isTimeZone(String(value).trim()) ? null : "Enter a time zone such as Europe/Berlin.") },
};

export const quietServerCodes = { invalid_quiet_hours: "tz" } as const;

export interface ApnsValues {
  teamId: string;
  keyId: string;
  bundleId: string;
  environment: string;
  keyP8: string;
}

/** A stored key may stay: the .p8 is needed only for the first setup. */
export function apnsRules(configured: boolean): FormRules<ApnsValues> {
  return {
    teamId: { label: "Team ID", required: true },
    keyId: { label: "Key ID", required: true },
    bundleId: { label: "Bundle ID", required: true },
    keyP8: {
      label: "APNs key (.p8)",
      required: !configured,
      check: (value) => (String(value).includes("PRIVATE KEY") ? null : "Paste the whole .p8 file, including the BEGIN and END lines."),
    },
  };
}

export const apnsServerFields = { team_id: "teamId", key_id: "keyId", bundle_id: "bundleId", key_p8: "keyP8" } as const;
export const apnsServerCodes = { invalid_apns_setup: "teamId", invalid_apns_key: "keyP8" } as const;
