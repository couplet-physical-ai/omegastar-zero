//! The container runtime the server runs its bundled services on: a namespace of a K3s cluster.
//!
//! A `ServiceSpec` says what to run: containers with their image, entrypoint arguments, plain and secret
//! environment, volumes, ports, readiness probe, memory limit and host aliases, grouped so they share one
//! network. `K3s` makes it so through the `k3s` command: each service gets a Deployment (one replica,
//! `Recreate`), a Service, a Secret and volume claims, applied server-side from standard input.
//!
//! It labels what it creates with the spec's fingerprint (`ServiceSpec.fingerprint`), so
//! `Policy.IfChanged` replaces a service only when its spec, image or a secret changed.

import type { Config, SocketAddr } from "../../core/index.ts";
import type { Output } from "./command.ts";
import { K3s, type StreamOptions } from "./k3s.ts";
import type { ServiceSpec, Target } from "./spec.ts";

/// The Zulip server container of the bundled chat pod, which the chat module runs `manage.py` in.
export const ZULIP: Readonly<Target> = Object.freeze({
  service: "omz-chat",
  container: "zulip",
});

/// When `Backend.ensure` replaces a service that already runs.
export const Policy = {
  /// Keep it whenever it runs.
  IfStopped: "IfStopped",
  /// Keep it when it runs with the same spec.
  IfChanged: "IfChanged",
  /// Always replace it.
  Always: "Always",
} as const;
export type Policy = (typeof Policy)[keyof typeof Policy];

/// What `Backend.ensure` did.
export const Applied = {
  Kept: "Kept",
  Created: "Created",
} as const;
export type Applied = (typeof Applied)[keyof typeof Applied];

/// A service as the runtime sees it, before any check of its own.
export const Health = {
  /// Nothing exists under its name.
  Missing: "Missing",
  /// It exists but does not run: stopped containers, or a Deployment scaled to zero.
  Stopped: "Stopped",
  /// K3s: it runs but its readiness probe has not passed.
  Starting: "Starting",
  /// Every container runs; on K3s, the pod is ready.
  Ready: "Ready",
} as const;
export type Health = (typeof Health)[keyof typeof Health];

/// What `Backend.ensureImage` found.
export const ImageState = {
  Present: "Present",
  Pulled: "Pulled",
  /// The cluster's nodes pull images when pods start.
  ByCluster: "ByCluster",
} as const;
export type ImageState = (typeof ImageState)[keyof typeof ImageState];

/// An address the daemon reaches a port of a service at.
export interface Endpoint {
  /// The port's name in the spec.
  name: string;
  addr: SocketAddr;
}

/// What every runtime does with a service. Failures reject with a `RuntimeError`.
///
/// Each method that runs commands takes `options.signal` last.
/// The signal represents the Rust caller dropping the future or timing out with `tokio::time::timeout`.
/// A request may have gone away.
/// On abort, the running `k3s` child receives SIGKILL, as with `kill_on_drop`.
/// No further command starts. The call rejects with the signal's reason.
export interface Backend {
  /// Starts `spec` unless `policy` lets the running service stay; pulls missing images first.
  /// Volumes and claims are kept, so a replaced service finds its data.
  ensure(spec: ServiceSpec, policy: Policy, options?: { signal?: AbortSignal | undefined }): Promise<Applied>;

  /// Stops the service, keeping it so `ensure` can bring it back.
  stop(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<void>;

  /// Removes the service but not its volumes or claims.
  remove(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<void>;

  /// Removes the volumes and claims of `spec`, and only those, for a purge after `remove`.
  removeVolumes(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<void>;

  health(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<Health>;

  /// Runs `argv` in a container, with `input` on its standard input. A non-zero exit is not an error.
  exec(
    target: Target,
    argv: readonly string[],
    input?: Uint8Array,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<Output>;

  /// Runs `argv` in a container and streams its standard output into the file `file` (created or truncated,
  /// owner-only) without holding it in memory. The answer has the exit code and the end of standard error.
  /// A non-zero exit is not an error; a failed call removes `file`.
  execToFile(target: Target, argv: readonly string[], file: string, options?: StreamOptions): Promise<Output>;

  /// Runs `argv` in a container with the file `file` streamed to its standard input without holding it
  /// in memory. The answer has the exit code and the last MiB of standard output and error.
  execFromFile(target: Target, argv: readonly string[], file: string, options?: StreamOptions): Promise<Output>;

  /// The last `lines` lines of a container's output, or why they cannot be read.
  logs(target: Target, lines: number, options?: { signal?: AbortSignal | undefined }): Promise<string>;

  /// Makes sure `image` is available, pulling it when the runtime pulls images itself.
  ensureImage(image: string, options?: { signal?: AbortSignal | undefined }): Promise<ImageState>;

  /// Where the daemon reaches each port of `spec`; on K3s this creates or updates its Service.
  endpoints(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<Endpoint[]>;

  /// Where the daemon reaches each port of `spec`, read only: creates and changes nothing; a missing Service
  /// has no endpoints.
  findEndpoints(spec: ServiceSpec, options?: { signal?: AbortSignal | undefined }): Promise<Endpoint[]>;
}

/// The K3s namespace of `config.runtime` (Rust's `K3s::from_config`).
export function fromConfig(config: Config): K3s {
  const runtime = config.runtime;
  return new K3s({
    program: runtime.k3s ?? "k3s",
    config: runtime.k3sConfigPath(),
    namespace: runtime.namespaceOrDefault(),
    access: runtime.access,
    nodeAddress: runtime.nodeAddress ?? "127.0.0.1",
    storageClass: runtime.storageClass,
  });
}

/// The runtime every service runs on: the K3s namespace of `[runtime]`.
export type Runtime = K3s;

/// `Runtime.fromConfig(config)` (Rust's `Runtime::from_config`, as `Runtime` aliases `K3s`).
export const Runtime = {
  fromConfig,
} as const;

export type { StreamOptions } from "./k3s.ts";
