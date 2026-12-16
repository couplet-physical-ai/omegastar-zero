// The setup wizard's field rules. They mirror the server, which stays the source of truth, in
// `crates/omz-setup/src`: `Dsn::parse` in `database.rs` for the connection string, `valid_domain` and `check_admin`
// in `api.rs` for the domain and the first admin, and `sso` in `api.rs` for Google sign-in. `rules.test.ts` reads
// those files and fails when a limit here drifts from them. Pairing codes and server addresses are read on the page
// only (`pairing.ts`, contract/pairing.md).
import { ApiError } from "../api/client";
import { type FormRules, sentence } from "../ui";
import { decodePairingCode, fingerprintFrom, serverAddress, setupTokenFrom } from "./pairing";

export const MIN_ADMIN_PASSWORD = 8;
const MAX_DOMAIN = 253;
const MAX_LABEL = 63;

export interface PairValues {
  code: string;
}
export interface ConnectValues {
  address: string;
  fingerprint: string;
}
export interface DatabaseValues {
  url: string;
}
export interface DomainValues {
  domain: string;
}
export interface SsoValues {
  clientId: string;
  clientSecret: string;
}
export interface AdminValues {
  name: string;
  email: string;
  password: string;
}

/** The message of a check that throws, such as the pairing code parsers. */
const thrown = (read: () => unknown): string | null => {
  try {
    read();
    return null;
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The desktop app needs a whole code (addresses and certificate); the browser takes a bare setup token too. */
export const pairRules = (desktop: boolean): FormRules<PairValues> => ({
  code: {
    label: "Pairing code",
    required: true,
    check: (value) => thrown(() => (desktop ? decodePairingCode(text(value)) : setupTokenFrom(text(value)))),
  },
});

export const connectRules: FormRules<ConnectValues> = {
  address: { label: "Server address", required: true, check: (value) => thrown(() => serverAddress(text(value))) },
  fingerprint: { label: "Certificate fingerprint", check: (value) => thrown(() => fingerprintFrom(text(value))) },
};

/** Why the server would refuse a connection string, as `Dsn::parse` reads it; null when it would take it. */
export function databaseUrlProblem(input: string): string | null {
  const url = input.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
  if (!scheme || !["postgres", "postgresql"].includes(scheme[1]?.toLowerCase() ?? "")) return "The connection string starts with postgres://.";
  const rest = url.slice(scheme[0].length);
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  const at = authority.lastIndexOf("@");
  const user = at >= 0 ? (authority.slice(0, at).split(":", 1)[0] ?? "") : "";
  const host = (at >= 0 ? authority.slice(at + 1) : authority).replace(/:\d*$/, "");
  if (!host) return "The connection string names no host.";
  if (!user) return "The connection string names no user.";
  const path = rest.slice(authority.length).split(/[?#]/, 1)[0] ?? "";
  let database = path.replace(/^\//, "");
  try {
    database = decodeURIComponent(database);
  } catch {
    // The server decodes leniently; an undecodable name still counts as given.
  }
  if (!database || database.includes("/")) return "The connection string names no database, as in …:5432/work.";
  return null;
}

export const databaseRules: FormRules<DatabaseValues> = {
  url: { label: "Connection string", required: true, check: (value) => databaseUrlProblem(text(value)) },
};

const labelOk = (label: string) => label.length >= 1 && label.length <= MAX_LABEL && !label.startsWith("-") && !label.endsWith("-") && /^[a-z0-9-]+$/.test(label);

/** A lowercase DNS name of at least two labels whose last label holds a letter (`valid_domain`). */
export function validDomain(input: string): boolean {
  const domain = input.trim().replace(/\.+$/, "").toLowerCase();
  const labels = domain.split(".");
  return labels.length >= 2 && domain.length <= MAX_DOMAIN && labels.every(labelOk) && /[a-z]/.test(labels.at(-1) ?? "");
}

export const domainRules: FormRules<DomainValues> = {
  domain: {
    label: "Domain",
    required: true,
    check: (value) => (validDomain(text(value)) ? null : "Use a DNS name such as work.example.com."),
  },
};

export const ssoRules: FormRules<SsoValues> = {
  clientId: { label: "Client ID", required: true },
  clientSecret: { label: "Client secret", required: true },
};

/** Something before the first `@` and a dot after it (`check_admin`). */
export function adminEmailOk(input: string): boolean {
  const email = input.trim();
  const at = email.indexOf("@");
  return at > 0 && email.slice(at + 1).includes(".");
}

export const adminRules: FormRules<AdminValues> = {
  name: { label: "Name", required: true },
  email: { label: "Email", required: true, check: (value) => (adminEmailOk(text(value)) ? null : "Enter an email address like name@example.com.") },
  password: { label: "Password", required: true, minLength: MIN_ADMIN_PASSWORD },
};

/** Where the setup answers land. None of them names a field in `error.fields` yet, so the codes place them. */
export const databaseServerCodes = {
  invalid_database_url: "url",
  database_unreachable: "url",
  database_no_create: "url",
  database_too_old: "url",
  database_not_utf8: "url",
} as const;
export const domainServerCodes = { invalid_domain: "domain" } as const;
export const ssoServerFields = { client_id: "clientId", client_secret: "clientSecret", "google.client_id": "clientId", "google.client_secret": "clientSecret" } as const;
export const ssoServerCodes = { invalid_google_client: "clientId" } as const;
export const adminServerCodes = { invalid_name: "name", invalid_email: "email", weak_password: "password" } as const;

/**
 * The server's hint joined to its message, for steps whose hint tells the person what to fix (the database and the
 * domain); a code placed on a field shows only the message otherwise.
 */
export function withHint(failure: unknown): unknown {
  if (!(failure instanceof ApiError) || !failure.hint) return failure;
  return new ApiError(failure.status, failure.code, `${sentence(failure.message)} ${sentence(failure.hint)}`, "", { ...failure.fields });
}
