//! What a service is, independent of the runtime that runs it.

import { createHash } from "node:crypto";

import type { IpAddr, Secret } from "../../core/index.ts";

/// A group of containers that share one network namespace and start and stop together:
/// a K3s Deployment with one replica.
///
/// Plain data, built as an object literal. Rust's methods live on the `ServiceSpec` companion object
/// (`ServiceSpec.fingerprint(spec)`, `ServiceSpec.images(spec)`), because a literal carries no methods.
export interface ServiceSpec {
  /// The pod, Deployment, Service and Secret name, such as `omz-chat`.
  name: string;
  /// The hostname the containers see; the runtime's default when unset.
  hostname: string | undefined;
  containers: Container[];
  /// The ports other programs reach the service on.
  ports: Port[];
  /// Volume claims that outlive the containers.
  volumes: Volume[];
  /// Extra `/etc/hosts` entries.
  hostAliases: HostAlias[];
}

/// One container of a service. Build it with `new Container(name, image)` (Rust's `Container::new`, also
/// `Container.new(name, image)`) and set the other fields; an object literal with every field works too.
export class Container {
  /// Short name, unique in the service: the K3s container name.
  name: string;
  image: string;
  /// Arguments to the image's entrypoint, which is kept.
  args: string[];
  /// Environment that may show up in the runtime's view of the container.
  env: [string, string][];
  /// Environment kept out of command lines and manifests, in the service's K3s Secret.
  secretEnv: [string, Secret][];
  mounts: Mount[];
  readiness: Probe | undefined;
  /// Memory limit in MiB.
  memoryMib: number | undefined;
  /// Ports the container takes on every address of the host, such as media over UDP that no proxy carries.
  hostPorts: HostPort[];

  /// A container with only a name and an image.
  constructor(name: string, image: string) {
    this.name = name;
    this.image = image;
    this.args = [];
    this.env = [];
    this.secretEnv = [];
    this.mounts = [];
    this.readiness = undefined;
    this.memoryMib = undefined;
    this.hostPorts = [];
  }

  /// A container with only a name and an image (Rust's `Container::new`).
  static new(name: string, image: string): Container {
    return new Container(name, image);
  }
}

/// A port published on every address of the host, outside any proxy.
export interface HostPort {
  /// The same number inside the container and on the host.
  port: number;
  protocol: Protocol;
}

/// `tcp` or `udp`, as serde writes it (`rename_all = "lowercase"`).
export type Protocol = "tcp" | "udp";

export const Protocol = {
  Tcp: "tcp",
  Udp: "udp",
  /// `tcp` or `udp`.
  asStr(protocol: Protocol): "tcp" | "udp" {
    switch (protocol) {
      case "tcp":
        return "tcp";
      case "udp":
        return "udp";
    }
  },
} as const;

/// A volume mounted into a container.
export interface Mount {
  volume: string;
  path: string;
}

/// Storage that outlives the containers: a K3s volume claim.
export interface Volume {
  name: string;
  /// What the claim asks for, in GiB.
  sizeGib: number;
}

/// A port of the service.
export interface Port {
  /// Lowercase name, such as `http`.
  name: string;
  /// The port the container listens on, and the K3s Service port.
  port: number;
}

/// How the runtime tells a container is ready: `{ kind: "Http", port, path }` or `{ kind: "Tcp", port }`
/// (`kind` = the Rust variant name).
export type Probe = { kind: "Http"; port: number; path: string } | { kind: "Tcp"; port: number };

export const Probe = {
  Http(fields: { port: number; path: string }): Probe {
    return { kind: "Http", port: fields.port, path: fields.path };
  },
  Tcp(fields: { port: number }): Probe {
    return { kind: "Tcp", port: fields.port };
  },
} as const;

/// An extra `/etc/hosts` line.
export interface HostAlias {
  /// The address in Rust's `IpAddr` Display form.
  ip: IpAddr;
  hostnames: string[];
}

/// A container of a running service, for `exec` and `logs`.
export interface Target {
  /// The service name.
  service: string;
  /// The container's short name.
  container: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/// serde's externally tagged form of a `Probe`.
function probeValue(probe: Probe): unknown {
  switch (probe.kind) {
    case "Http":
      return { Http: { port: probe.port, path: probe.path } };
    case "Tcp":
      return { Tcp: { port: probe.port } };
  }
}

/// The value serde builds for a container, in field order. Secret values become their SHA-256,
/// so a fingerprint changes when one does without holding it.
function containerValue(container: Container): Record<string, unknown> {
  const value: Record<string, unknown> = {
    name: container.name,
    image: container.image,
    args: container.args,
    env: container.env.map(([key, text]) => [key, text]),
    secret_env: container.secretEnv.map(([key, secret]) => [key, sha256Hex(secret.expose())]),
    mounts: container.mounts.map((mount) => ({ volume: mount.volume, path: mount.path })),
    readiness: container.readiness === undefined ? null : probeValue(container.readiness),
    memory_mib: container.memoryMib ?? null,
  };
  if (container.hostPorts.length > 0) {
    value["host_ports"] = container.hostPorts.map((host) => ({ port: host.port, protocol: host.protocol }));
  }
  return value;
}

/// The text `serde_json::to_string(spec)` gave: the spec in its serde field names and order.
export function serviceSpecJson(spec: ServiceSpec): string {
  return JSON.stringify({
    name: spec.name,
    hostname: spec.hostname ?? null,
    containers: spec.containers.map(containerValue),
    ports: spec.ports.map((port) => ({ name: port.name, port: port.port })),
    volumes: spec.volumes.map((volume) => ({ name: volume.name, size_gib: volume.sizeGib })),
    host_aliases: spec.hostAliases.map((alias) => ({ ip: alias.ip, hostnames: alias.hostnames })),
  });
}

/// A digest of everything in the spec, secrets included through their own digests.
/// Runtimes label what they create with it, to tell whether a running service matches.
export function fingerprint(spec: ServiceSpec): string {
  return sha256Hex(serviceSpecJson(spec));
}

/// Every image the service runs.
export function serviceImages(spec: ServiceSpec): string[] {
  return spec.containers.map((container) => container.image);
}

/// Rust's `impl ServiceSpec` methods, for a spec built as a literal.
export const ServiceSpec = {
  fingerprint,
  images: serviceImages,
  /// `serde_json::to_string(spec)`.
  toJson: serviceSpecJson,
} as const;
