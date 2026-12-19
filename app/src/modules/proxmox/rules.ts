// The Proxmox forms' field rules. They mirror the server, which stays the source of truth:
// `server/src/modules/proxmox/pve.ts` (`normalizeUrl`, `normalizeFingerprint`, the `user@realm!name` of `Token`),
// and `server/src/modules/proxmox/admin.ts` (`checkSettings`).
// `rules.test.ts` reads those files and fails when a rule here drifts from them.
import type { FieldRule, FormRules } from "../../ui";

export const POLL_MIN_S = 2;
export const POLL_MAX_S = 300;
export const SUSTAIN_MAX_S = 86_400;
export const FINGERPRINT_HEX = 64;

/** What `normalize_url` takes: `https://host:port`, `host:port` or a bare host, never another scheme. */
export function hostUrlProblem(text: string): string | null {
  const trimmed = text.trim();
  const full = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  if (!full.startsWith("https://")) return "Use https://, the way the host's web interface answers.";
  try {
    return new URL(full).hostname ? null : "Enter the host's address, such as https://pve1.lan:8006.";
  } catch {
    return "Enter the host's address, such as https://pve1.lan:8006.";
  }
}

/** `AB:CD:…` or plain hex: 32 bytes once the colons are gone (`normalize_fingerprint`). */
export function fingerprintProblem(text: string): string | null {
  const plain = text.trim().replaceAll(":", "");
  return plain.length === FINGERPRINT_HEX && /^[0-9a-f]+$/i.test(plain) ? null : "A fingerprint is 32 bytes of hex, as pvenode cert info prints it.";
}

export interface HostValues {
  url: string;
  tokenId: string;
  tokenSecret: string;
  fingerprint: string;
}

export const hostRules: FormRules<HostValues> = {
  url: { label: "Address", required: true, check: (value) => hostUrlProblem(String(value)) },
  tokenId: {
    label: "Token id",
    required: true,
    pattern: /^\s*[^\s@!]+@[^\s@!]+![^\s@!]+\s*$/,
    message: "A token id reads user@realm!name, such as omz@pve!omz.",
  },
  tokenSecret: { label: "Token secret", required: true },
  fingerprint: { label: "Certificate fingerprint", check: (value) => fingerprintProblem(String(value)) },
};

/** Where the server's answers to `POST /hosts` land on the form: `error.fields` names url, token_id, token_secret and fingerprint. */
export const hostServerFields = { token_id: "tokenId", token_secret: "tokenSecret" } as const;
/** The host's own refusals, 502s that name no field. */
export const hostServerCodes = {
  host_unreachable: "url",
  fingerprint_mismatch: "fingerprint",
  token_invalid: "tokenId",
} as const;

export interface SettingsValues {
  cpu: string;
  mem: string;
  storage: string;
  /** Minutes. */
  sustain: string;
  poll: string;
  notify: boolean;
}

/** A threshold as a percent: the server takes shares above 0 and up to 1. */
const percent = (label: string): FieldRule<SettingsValues> => ({ label, required: true, format: "integer", min: 1, max: 100 });

export const settingsRules: FormRules<SettingsValues> = {
  cpu: percent("CPU"),
  mem: percent("Memory"),
  storage: percent("Storage"),
  sustain: { label: "For at least", required: true, format: "integer", min: 0, max: SUSTAIN_MAX_S / 60 },
  poll: { label: "Check every", required: true, format: "integer", min: POLL_MIN_S, max: POLL_MAX_S },
};

export const settingsServerFields = {
  "thresholds.cpu": "cpu",
  "thresholds.mem": "mem",
  "thresholds.storage": "storage",
  "thresholds.sustain_s": "sustain",
  poll_s: "poll",
} as const;
