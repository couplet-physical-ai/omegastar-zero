import { OmzError } from "../../core/index.ts";

const HINT_REACH =
  "Check that the daemon reaches the host on port 8006 and that the host is up, then run `omzero proxmox host-test <id>`.";
const HINT_PIN = "The host's certificate changed. Enroll the host again so the new fingerprint is pinned.";
const HINT_TOKEN = "Enroll the host again: enroll.sh makes a new token with the OMZMonitor role.";
const HINT_PVE = "Read the message from Proxmox; the task log or journal on the host may say more.";
const HINT_CODE = "Make a new code with `omzero proxmox enroll-code` and run the command it prints.";
const HINT_ADDRESS =
  "Give the server's address as the Proxmox nodes see it, such as `10.0.0.5` or `omz.lan:7443`.";
const HINT_UNKNOWN =
  "Take the id from `omzero proxmox overview`, `guest-list` or `storage-list`; a node id is `<cluster>/<node>`.";
const HINT_INTERNAL = "Retry. If it keeps failing, check the server log.";

/** The variants of {@link ProxmoxError}, with their fields; `source` is the cause. */
export type ProxmoxErrorVariant =
  | { kind: "Unreachable"; url: string; source: Error }
  | { kind: "NoAnswer"; url: string; source: Error }
  | { kind: "FingerprintMismatch"; url: string; source: Error }
  | { kind: "TokenInvalid"; status: number; message: string }
  | { kind: "Pve"; status: number; message: string }
  | { kind: "Decode"; path: string; source: Error }
  | { kind: "Url"; url: string; source: Error }
  | { kind: "Fingerprint" }
  | { kind: "Client"; source: Error }
  | { kind: "CertificatePem"; path: string; source: Error }
  | { kind: "CertificateParse"; path: string; source: Error }
  | { kind: "CodeExpired" }
  | { kind: "Gzip"; path: string; source: Error }
  | { kind: "Unknown"; what: string }
  | { kind: "Address"; address: string }
  | { kind: "Core"; source: OmzError };

export type ProxmoxErrorKind = ProxmoxErrorVariant["kind"];

function display(v: ProxmoxErrorVariant): string {
  switch (v.kind) {
    case "Unreachable":
    case "NoAnswer":
      return `cannot reach the Proxmox host at ${v.url}`;
    case "FingerprintMismatch":
      return `the certificate of ${v.url} is not the pinned one`;
    case "TokenInvalid":
      return `Proxmox refused the API token (${v.status}): ${v.message}`;
    case "Pve":
      return `Proxmox answered ${v.status}: ${v.message}`;
    case "Decode":
      return `Proxmox answered ${v.path} with JSON this module does not read`;
    case "Url":
      return `${v.url} is not a Proxmox host URL`;
    case "Fingerprint":
      return "a fingerprint is 32 bytes of hex, as `pvenode cert info` prints it";
    case "Client":
      return "cannot make the HTTPS client for the host";
    case "CertificatePem":
      return `cannot read the server certificate ${v.path}`;
    case "CertificateParse":
      return `the server certificate ${v.path} does not parse`;
    case "CodeExpired":
      return "the enrollment code is unknown, used or expired";
    case "Gzip":
      return `cannot unpack the answer to ${v.path}`;
    case "Unknown":
      return `no enrolled Proxmox host has ${v.what}`;
    case "Address":
      return `${v.address} is not an address Proxmox nodes can reach`;
    case "Core":
      return v.source.message;
  }
}

/** The cause of an error, as `std::error::Error::source` gives it: `source` first, then the standard `cause`. */
function sourceOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const own = (error as { source?: unknown }).source;
  if (own !== undefined && own !== null) return own;
  const cause = (error as { cause?: unknown }).cause;
  return cause === null ? undefined : cause;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Failures of this module, each with the error code the API answers with. */
export class ProxmoxError extends Error {
  readonly kind: ProxmoxErrorKind;
  readonly variant: ProxmoxErrorVariant;
  readonly url?: string;
  readonly status?: number;
  readonly path?: string;
  readonly what?: string;
  readonly address?: string;
  readonly source?: Error;

  constructor(variant: ProxmoxErrorVariant) {
    super(display(variant));
    this.name = "ProxmoxError";
    this.variant = variant;
    this.kind = variant.kind;
    Object.assign(this, variant);
    // `message` of the Pve and TokenInvalid variants is Proxmox's text; Error.message stays the Display text.
    this.message = display(variant);
  }

  /** The message with every source (`Core` is transparent, so its source chain starts at the core error's own). */
  chain(): string {
    let text = this.message;
    let source: unknown = this.kind === "Core" ? sourceOf(this.source) : this.source;
    while (source !== undefined) {
      text = `${text}: ${messageOf(source)}`;
      source = sourceOf(source);
    }
    return text;
  }

  /** The API error code. */
  code(): string {
    return this.answer()[1];
  }

  /**
   * An input check that failed (`invalid_url`, `invalid_fingerprint`, `invalid_address`) as a validation failure
   * on the request field `field`; any other failure answers as usual.
   */
  onField(field: string): OmzError {
    let message: string;
    switch (this.kind) {
      case "Url":
        message = "Use the host's address, such as https://pve.lan:8006";
        break;
      case "Fingerprint":
        message = "Use the 64 hex digits `pvenode cert info` prints";
        break;
      case "Address":
        message = "Use an address the Proxmox nodes reach, such as 10.0.0.5 or omz.lan:7443";
        break;
      default:
        return this.toOmz();
    }
    return OmzError.field(this.code(), field, message);
  }

  /** `impl From<ProxmoxError> for omz_core::Error`. */
  toOmz(): OmzError {
    if (this.variant.kind === "Core") return this.variant.source;
    const [status, code, hint] = this.answer();
    return OmzError.domain(status, code, this.chain(), hint);
  }

  private answer(): [number, string, string] {
    switch (this.kind) {
      case "Unreachable":
      case "NoAnswer":
        return [502, "host_unreachable", HINT_REACH];
      case "FingerprintMismatch":
        return [502, "fingerprint_mismatch", HINT_PIN];
      case "TokenInvalid":
        return [502, "token_invalid", HINT_TOKEN];
      case "Pve":
      case "Decode":
      case "Gzip":
        return [502, "pve_error", HINT_PVE];
      case "Url":
        return [400, "invalid_url", HINT_REACH];
      case "Fingerprint":
        return [400, "invalid_fingerprint", HINT_PIN];
      case "Address":
        return [400, "invalid_address", HINT_ADDRESS];
      case "CodeExpired":
        return [403, "code_expired", HINT_CODE];
      case "Unknown":
        return [404, "not_found", HINT_UNKNOWN];
      case "Client":
      case "CertificatePem":
      case "CertificateParse":
      case "Core":
        return [500, "proxmox_internal", HINT_INTERNAL];
    }
  }
}

/** `impl From<ProxmoxError> for omz_core::Error`, as a free function. */
export function proxmoxErrorInto(error: ProxmoxError): OmzError {
  return error.toOmz();
}
