// Profile failures use one class. The variant is in `kind`, and its Display text is in `message`.

/// `pairing::PREFIX`, repeated here so this file needs no import (pairing.ts imports this one).
const PAIRING_PREFIX = "OMZ1-";

/// Error variants, named in snake case.
export type ProfileErrorKind =
  | "read"
  | "write"
  | "parse"
  | "encode"
  | "no_home"
  | "unknown_profile"
  | "no_server"
  | "pairing_prefix"
  | "pairing_base64"
  | "pairing_json"
  | "pairing_version"
  | "pairing_no_hosts"
  | "fingerprint"
  | "client"
  | "tls"
  | "unreachable";

/// The fields carried by each error variant.
export type ProfileErrorData =
  | { kind: "read" | "write" | "parse"; path: string; cause: unknown }
  | { kind: "encode" | "pairing_base64" | "pairing_json" | "client" | "tls"; cause: unknown }
  | { kind: "no_home" | "no_server" | "pairing_prefix" | "pairing_no_hosts" | "fingerprint" }
  | { kind: "unknown_profile"; name: string }
  | { kind: "pairing_version"; version: number }
  | { kind: "unreachable"; tried: string };

/// The `#[error(...)]` text of each variant.
function display(data: ProfileErrorData): string {
  switch (data.kind) {
    case "read":
      return `cannot read ${data.path}`;
    case "write":
      return `cannot write ${data.path}`;
    case "parse":
      return `invalid profile file ${data.path}`;
    case "encode":
      return "cannot encode the profile file";
    case "no_home":
      return "neither XDG_CONFIG_HOME nor HOME is set";
    case "unknown_profile":
      return `no profile named ${data.name}`;
    case "no_server":
      return "no server configured: pair with a server, log in, or set OMZ_URL";
    case "pairing_prefix":
      return `a pairing code starts with ${PAIRING_PREFIX}`;
    case "pairing_base64":
      return "the pairing code is not valid base64url";
    case "pairing_json":
      return "the pairing code does not hold the expected JSON";
    case "pairing_version":
      return `pairing code version ${data.version} is not supported; update omzero`;
    case "pairing_no_hosts":
      return "the pairing code lists no server address";
    case "fingerprint":
      return "the certificate fingerprint must be 64 hex characters";
    case "client":
      return "cannot build the HTTPS client";
    case "tls":
      return "cannot build the TLS configuration";
    case "unreachable":
      return `no address in the pairing code answered: ${data.tried}`;
  }
}

/// Failures of the profile file, pairing codes and pinned HTTPS. Thrown, never returned.
/// `message` preserves the Display text; `cause` carries the source error.
/// `path`, `tried` and `version` carry the variant's fields, and `name` the profile name of `unknown_profile`
/// (every other variant keeps `name` = "ProfileError").
export class ProfileError extends Error {
  readonly kind: ProfileErrorKind;
  /// `read`, `write`, `parse`.
  readonly path?: string;
  /// `unreachable`.
  readonly tried?: string;
  /// `pairing_version`.
  readonly version?: number;

  constructor(data: ProfileErrorData) {
    super(display(data), "cause" in data ? { cause: data.cause } : undefined);
    this.kind = data.kind;
    if ("path" in data) this.path = data.path;
    if ("tried" in data) this.tried = data.tried;
    if ("version" in data) this.version = data.version;
    if ("name" in data) this.name = data.name;
  }

  override toString(): string {
    return `ProfileError: ${this.message}`;
  }
}

ProfileError.prototype.name = "ProfileError";
