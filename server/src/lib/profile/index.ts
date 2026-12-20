// The `omzero` command and server share this client. It reads and writes profile files.
// It decodes pairing codes and makes HTTPS requests with certificate pinning.
// The desktop shell uses a separate reader for the shared profile format.

export { PUBLIC_URL_HEADER, domainSwitch, switchTarget } from "./domain.ts";
export { type ProfileErrorData, type ProfileErrorKind, ProfileError } from "./errors.ts";
export {
  DEFAULT_PROFILE,
  Overrides,
  type Profile,
  Profiles,
  type Resolved,
  Secret,
  defaultPath,
  pathFrom,
} from "./file.ts";
export { PREFIX, PairingCode } from "./pairing.ts";
export {
  type Certificate,
  type Connected,
  PIN_MISMATCH,
  type PinnedClient,
  type PinnedInit,
  type TlsOptions,
  connect,
  fingerprintOf,
  pinnedClient,
  probeCertificate,
  tlsConfig,
} from "./tls.ts";
