// The field rules of the Settings forms and of Settings → Notifications.
// They mirror the server, which stays the source of truth.
// `rules.test.ts` reads the server files and fails when a limit here drifts from them.
// - API keys: `createKey` and `checkScopes` in `server/src/modules/identity/http.ts` (`MAX_NAME`).
// - Passkey names: `label` in `server/src/modules/identity/credentials.ts` (`MAX_LABEL`).
// - New passwords: `checkNewPassword` there, and `setPassword` in `server/src/modules/identity/security.ts`.
//   The length is the app's own floor. Keycloak's policy checks the rest.
// - Domain: `validDomain` in `server/src/modules/setup/api.ts`, called by `check` and `setDomain` in `server_api.ts`.
// - Own certificate: `parseCustom` in `server/src/modules/setup/tls.ts`. Google: `setGoogle` in `server_api.ts`.
// - Service modules: `install` in `server/src/modules/services/http.ts`.
// - Quiet hours: `check` in `server/src/modules/notify/quiet.ts`.
// - Apple push: `setApns` in `server/src/modules/notify/handlers.ts` and `Signer.load` in `server/src/modules/notify/apns.ts`.
// - Service hosts: `place`, `isLabel` and `validUpstream` in `server/src/modules/setup/hostnames.ts`.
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
  scopes: { label: "Scopes", required: true, requiredMessage: "Choose at least one scope." },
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
/** `invalid_certificate` names `cert_pem` or `key_pem` itself, so it maps to no one field; an expired one is always the chain. */
export const certificateServerCodes = { certificate_expired: "cert" } as const;

export interface GoogleValues {
  clientId: string;
  clientSecret: string;
}

export const googleRules: FormRules<GoogleValues> = {
  clientId: { label: "Client ID", required: true },
  clientSecret: { label: "Client secret", required: true },
};

export const googleServerFields = { client_id: "clientId", client_secret: "clientSecret" } as const;
/** `invalid_google_client` names `client_id` or `client_secret` itself, so no code maps to a field. */
export const googleServerCodes = {} as const;

export interface InstallValues {
  source: string;
  manifest: string;
}

/**
 * A source or a pasted manifest, not both, and a manifest that reads as a JSON object.
 * Each field is required while the other is blank, so both say Required until one is filled.
 */
export const installRules: FormRules<InstallValues> = {
  source: {
    required: (values) => !values.manifest.trim(),
    requiredMessage: "Give a manifest URL or image, or paste omz-module.json.",
    check: (_value, values) => (values.manifest.trim() ? "Give a URL or image, or paste a manifest, not both." : null),
  },
  manifest: {
    required: (values) => !values.source.trim(),
    requiredMessage: "Paste omz-module.json, or give a manifest URL or image above.",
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

/** Whether `HH:MM` is a time of day, as `clock` in `quiet.ts` reads it. */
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

/** The server names `quiet_hours.start`, `quiet_hours.end` or `quiet_hours.tz`. */
export const quietServerFields = { "quiet_hours.start": "start", "quiet_hours.end": "end", "quiet_hours.tz": "tz" } as const;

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
/** `invalid_apns_setup` names `team_id` or `key_id` itself; a key that does not read is always the .p8. */
export const apnsServerCodes = { invalid_apns_key: "keyP8" } as const;

/** One DNS label of lowercase letters, digits and dashes, as `is_label` checks a service id and a prefix. */
export const isHostLabel = (text: string): boolean => text.length >= 1 && text.length <= 63 && !text.startsWith("-") && !text.endsWith("-") && /^[a-z0-9-]+$/.test(text);

export const RESERVED_HOST_PREFIXES: readonly string[] = ["www", "api"];

/** `host:port` and nothing else, as `valid_upstream` takes it. */
export function isUpstream(text: string): boolean {
  const at = text.lastIndexOf(":");
  const port = Number(text.slice(at + 1));
  if (at <= 0 || !/^\d+$/.test(text.slice(at + 1)) || port > 65535) return false;
  try {
    const url = new URL(`http://${text}/`);
    return url.hostname !== "" && url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

export interface HostnameValues {
  service: string;
  prefix: string;
  upstream: string;
  port: string;
}

export const hostnameRules: FormRules<HostnameValues> = {
  service: {
    label: "Service",
    required: true,
    check: (value) => (isHostLabel(String(value).trim()) ? null : "Lowercase letters, digits and dashes, such as erp."),
  },
  prefix: {
    label: "Name",
    required: true,
    check: (value) => {
      const prefix = String(value).trim().toLowerCase();
      if (!isHostLabel(prefix)) return "One name of lowercase letters, digits and dashes, such as erp.";
      return RESERVED_HOST_PREFIXES.includes(prefix) ? `${prefix} is kept for the server itself. Pick another name.` : null;
    },
  },
  upstream: {
    label: "Upstream",
    required: true,
    check: (value) => (isUpstream(String(value).trim()) ? null : "Enter host:port, such as 10.0.0.5:8080."),
  },
  port: {
    label: "Port",
    check: (value) => {
      const text = String(value).trim();
      if (!text) return null;
      const port = Number(text);
      return /^\d+$/.test(text) && port >= 1024 && port <= 65535 ? null : "A port from 1024 to 65535, or leave it empty.";
    },
  },
};

export const hostnameServerCodes = { hostname_taken: "prefix" } as const;
