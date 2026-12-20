//! The container runtime the server runs its bundled services on (the TypeScript port of `omz-runtime`).
//! Every `pub` item of the crate, under its Rust name: `Output`, `RuntimeError`, `K3s`, `K3sSettings`,
//! `SPEC_ANNOTATION`, `secretName`, `Rollout`, `Container`, `HostAlias`, `HostPort`, `Mount`, `Port`, `Probe`,
//! `Protocol`, `ServiceSpec`, `Target`, `Volume`, `ZULIP`, `Runtime`, `Policy`, `Applied`, `Health`,
//! `ImageState`, `Endpoint`, `Backend` and the `images` module.

export * from "./runtime.ts";
export * from "./command.ts";
export * from "./error.ts";
export * from "./spec.ts";
// k3s.ts and rollout.ts also export crate-internal helpers whose names collide (`deployment`), so only the crate's
// `pub use` items are re-exported from them, as lib.rs does.
export { execCommand, K3s, type K3sSettings, type Redirect, redirectManifests, SPEC_ANNOTATION, secretName } from "./k3s.ts";
export { type Failure, type Fault, Rollout, Watch } from "./rollout.ts";
export * as images from "./images.ts";
