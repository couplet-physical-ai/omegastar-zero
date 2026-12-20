//! A namespace of a K3s cluster, driven through the `k3s` command.
//! Each service gets a Deployment (one replica, `Recreate`), a Service, a Secret and volume claims,
//! applied server-side from manifests on standard input.
//! On a K3s node the backend pulls images ahead with K3s's bundled `crictl`,
//! so a rollout waits only for the old pod to stop.

import { z } from "zod";

import {
  type Access,
  dbg,
  deserializeJsonText,
  type IpAddr,
  logger,
  parseIpAddr,
  serde,
  SocketAddr,
  string,
  u16,
  u32,
} from "../../core/index.ts";
import { args, label, logText, Output, output, run, tail } from "./command.ts";
import { RuntimeError } from "./error.ts";
import * as rollout from "./rollout.ts";
import { entry, type EndpointSlice, type List, type Pod, type ReplicaSet } from "./rollout.ts";
import { Applied, type Backend, type Endpoint, Health, ImageState, Policy } from "./runtime.ts";
import { type Container, fingerprint as specFingerprint, type Probe, type ServiceSpec, type Target } from "./spec.ts";

const log = logger("omz_runtime::k3s");

const SHORT_MS = 120_000;
const PULL_MS = 3_600_000;
/// The annotation holding the spec's fingerprint, on the Deployment and its pod template.
export const SPEC_ANNOTATION = "omzero.io/spec";
const NAME_LABEL = "omzero.io/service";
const MANAGER_LABEL = "omzero.io/managed-by";
const MANAGER = "omzero";

/// A JSON manifest, built with its keys in the order the Rust `json!` macro (a `BTreeMap`, as serde_json
/// runs without `preserve_order`) wrote them.
type Value = unknown;

/// serde_json's `Map` without `preserve_order` is a `BTreeMap`: keys come out sorted by their bytes.
/// Every object of a manifest goes through this, so `JSON.stringify` writes the Rust text.
function sorted(fields: Record<string, Value>): Record<string, Value> {
  const keys = Object.keys(fields).toSorted(compareBytes);
  const out: Record<string, Value> = {};
  for (const key of keys) {
    out[key] = fields[key];
  }
  return out;
}

/// Byte order of the UTF-8 text, which `String`'s `Ord` uses.
function compareBytes(a: string, b: string): number {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return Buffer.compare(left, right);
}

/// Where and how the backend reaches the cluster.
export interface K3sSettings {
  /// The `k3s` executable.
  program: string;
  /// The cluster's credentials file, such as `/etc/rancher/k3s/k3s.yaml`.
  config: string;
  namespace: string;
  access: Access;
  nodeAddress: IpAddr;
  storageClass: string | undefined;
}

/// The parts of a Deployment the backend reads back.
export interface FoundDeployment {
  metadata: { annotations: Record<string, string> };
  spec: { replicas?: number | undefined };
  status: { readyReplicas?: number | undefined };
}

/// The parts of a Service the backend reads back.
export interface FoundService {
  spec: ServiceFields;
}

export interface ServiceFields {
  /// Rust's `cluster_ip`.
  clusterIP?: string | undefined;
  ports: ServicePort[];
}

export interface ServicePort {
  name: string;
  port: number;
  nodePort?: number | undefined;
}

/// `#[serde(default)]` on a derived struct named `name` (`Default` derived).
function defaulted<S extends z.ZodType>(schema: S, name: string): S {
  return serde(schema, { name, default: true });
}

const foundDeployment = defaulted(
  z.object({
    metadata: defaulted(z.object({ annotations: z.record(z.string(), string()) }), "Metadata"),
    spec: defaulted(z.object({ replicas: u32().optional() }), "DeploymentSpec"),
    status: defaulted(z.object({ readyReplicas: u32().optional() }), "DeploymentStatus"),
  }),
  "Deployment",
);

const foundService = defaulted(
  z.object({
    spec: defaulted(
      z.object({
        clusterIP: string().optional(),
        ports: z.array(defaulted(z.object({ name: string(), port: u16(), nodePort: u16().optional() }), "ServicePort")),
      }),
      "ServiceFields",
    ),
  }),
  "Service",
);

// Checks that each schema's output is the interface above.
const shapesMatch: [
  z.output<typeof foundDeployment> extends FoundDeployment ? true : never,
  z.output<typeof foundService> extends FoundService ? true : never,
] = [true, true];
void shapesMatch;

/// Reads a Service the way `serde_json::from_str::<Service>` did (for tests and callers holding the text).
export function parseService(text: string): FoundService {
  return deserializeJsonText(text, foundService);
}

/// The text of a manifest, as `Value::to_string()` wrote it.
function manifestText(value: Value): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/// The K3s backend.
export class K3s implements Backend {
  readonly program: string;
  readonly config: string;
  readonly namespace: string;
  readonly access: Access;
  readonly nodeAddress: IpAddr;
  readonly storageClass: string | undefined;

  constructor(settings: K3sSettings) {
    this.program = settings.program;
    this.config = settings.config;
    this.namespace = settings.namespace;
    this.access = settings.access;
    this.nodeAddress = settings.nodeAddress;
    this.storageClass = settings.storageClass;
  }

  /// Rust's `K3s::new`.
  static new(settings: K3sSettings): K3s {
    return new K3s(settings);
  }

  /// Rust's `namespace()` (the namespace is also the `namespace` property).
  namespaceName(): string {
    return this.namespace;
  }

  /// `k3s kubectl <sub> --kubeconfig <config> --namespace <namespace> rest`.
  command(sub: string, rest: readonly string[]): string[] {
    const list = this.clusterCommand([sub]);
    list.push(...args(["--namespace", this.namespace]));
    list.push(...args(rest));
    return list;
  }

  private run(command: readonly string[], input: Uint8Array | undefined, signal?: AbortSignal): Promise<string> {
    return run(this.program, command, input, SHORT_MS, { signal });
  }

  private output(
    command: readonly string[],
    input: Uint8Array | undefined,
    signal?: AbortSignal,
  ): Promise<Output> {
    return output(this.program, command, input, SHORT_MS, { signal });
  }

  /// Applies `items` server-side as one list, taking over fields others changed (such as a manual scale).
  private async apply(items: Value[], signal?: AbortSignal): Promise<void> {
    const list = sorted({ apiVersion: "v1", kind: "List", items });
    const command = this.command("apply", [
      "--server-side",
      "--field-manager",
      MANAGER,
      "--force-conflicts",
      "-f",
      "-",
    ]);
    await this.run(command, manifestText(list), signal);
  }

  /// `k3s kubectl <rest> --kubeconfig <config>`, for objects outside the namespace.
  clusterCommand(rest: readonly string[]): string[] {
    const list = args(["kubectl"]);
    list.push(...args(rest));
    list.push("--kubeconfig", this.config);
    return list;
  }

  /// Creates the namespace when it is missing. A role confined to the namespace may not read namespaces;
  /// then the namespace is taken to exist.
  private async ensureNamespace(signal?: AbortSignal): Promise<void> {
    const command = this.clusterCommand(["get", "namespace", this.namespace, "--ignore-not-found", "-o", "name"]);
    const out = await this.output(command, undefined, signal);
    if (!out.success()) {
      log.info("cannot read the namespace, taking it to exist", {
        namespace: this.namespace,
        error: tail(out.stderr),
      });
      return;
    }
    if (out.text().length === 0) {
      await this.createNamespace(signal);
    }
  }

  private async createNamespace(signal?: AbortSignal): Promise<void> {
    log.info("creating the namespace", { namespace: this.namespace });
    const create = this.clusterCommand(["apply", "--server-side", "--field-manager", MANAGER, "-f", "-"]);
    const manifest = namespace(this.namespace);
    await this.run(create, manifestText(manifest), signal);
  }

  private async deployment(name: string, signal?: AbortSignal): Promise<FoundDeployment | undefined> {
    const command = this.command("get", ["deployment", name, "--ignore-not-found", "-o", "json"]);
    const found = await this.run(command, undefined, signal);
    return parseOptional(found, label(this.program, command));
  }

  private async service(name: string, signal?: AbortSignal): Promise<FoundService> {
    const command = this.command("get", ["service", name, "-o", "json"]);
    const found = await this.run(command, undefined, signal);
    return this.parse(command, found, foundService);
  }

  /// Where the rollout of the Deployment `name` stands.
  /// It is done once its newest pod generation alone is ready and its Service sends to that generation only.
  /// Then a health check through the Service reaches a new pod.
  /// When the endpoint slices cannot be read, only the pods are checked.
  /// `options.signal`: see `Backend`.
  async rollout(name: string, options: { signal?: AbortSignal | undefined } = {}): Promise<rollout.Rollout> {
    const { signal } = options;
    const command = this.command("get", ["deployment", name, "--ignore-not-found", "-o", "json"]);
    const found = await this.run(command, undefined, signal);
    const current =
      found.trim().length === 0 ? undefined : this.parse(command, found, rollout.deploymentSchema);
    const selector = `${NAME_LABEL}=${name}`;
    const sets: List<ReplicaSet> = await this.list("replicaset", selector, rollout.replicaSetSchema, signal);
    const pods: List<Pod> = await this.list("pod", selector, rollout.podSchema, signal);
    const sliceSelector = `kubernetes.io/service-name=${name}`;
    let slices: List<EndpointSlice> | undefined;
    try {
      slices = await this.list("endpointslice", sliceSelector, rollout.endpointSliceSchema, signal);
    } catch (error) {
      if (!(error instanceof RuntimeError)) {
        throw error;
      }
      log.info("cannot read the endpoint slices", { service: dbg(name), error: error.chain() });
      slices = undefined;
    }
    return rollout.state(current, sets.items, pods.items, slices?.items);
  }

  private async list<S extends z.ZodType>(
    kind: string,
    selector: string,
    item: S,
    signal?: AbortSignal,
  ): Promise<List<z.output<S>>> {
    const command = this.command("get", [kind, "-l", selector, "-o", "json"]);
    const found = await this.run(command, undefined, signal);
    return this.parse(command, found, rollout.listSchema(item)) as List<z.output<S>>;
  }

  private parse<S extends z.ZodType>(command: readonly string[], found: string, schema: S): z.output<S> {
    try {
      return deserializeJsonText(found, schema);
    } catch (source) {
      throw new RuntimeError({ kind: "Answer", command: label(this.program, command), source });
    }
  }

  /// The namespace's own manifest.
  namespaceManifest(): Value {
    return namespace(this.namespace);
  }

  /// Every manifest of `spec`: its Secret, claims, Service and Deployment.
  manifests(spec: ServiceSpec, fingerprint: string): Value[] {
    const items: Value[] = [];
    const own = secret(spec, this.namespace);
    if (own !== undefined) {
      items.push(own);
    }
    for (const volume of spec.volumes) {
      items.push(claim(volume.name, volume.sizeGib, this.namespace, this.storageClass));
    }
    const front = service(spec, this.namespace, this.access);
    if (front !== undefined) {
      items.push(front);
    }
    items.push(deployment(spec, fingerprint, this.namespace));
    return items;
  }

  async ensure(spec: ServiceSpec, policy: Policy, options: { signal?: AbortSignal | undefined } = {}): Promise<Applied> {
    const { signal } = options;
    const print = specFingerprint(spec);
    await this.ensureNamespace(signal);
    const found = await this.deployment(spec.name, signal);
    if (keep(found, print, policy)) {
      return Applied.Kept;
    }
    log.info("applying", { service: spec.name, namespace: this.namespace });
    await this.apply(this.manifests(spec, print), signal);
    const unchanged = (found === undefined ? undefined : entry(found.metadata.annotations, SPEC_ANNOTATION)) === print;
    if (policy === Policy.Always && unchanged) {
      const target = `deployment/${spec.name}`;
      await this.run(this.command("rollout", ["restart", target]), undefined, signal);
    }
    return Applied.Created;
  }

  async stop(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const target = `deployment/${spec.name}`;
    await this.run(this.command("scale", [target, "--replicas=0"]), undefined, options.signal);
  }

  async remove(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const selector = `${NAME_LABEL}=${spec.name}`;
    const command = this.command("delete", ["deployment,service,secret", "-l", selector, "--ignore-not-found"]);
    await this.run(command, undefined, options.signal);
  }

  async health(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<Health> {
    return health(await this.deployment(spec.name, options.signal));
  }

  /// Aborting the caller's signal kills `kubectl exec`. Dropping the Rust future does the same.
  /// The call rejects with the signal's reason.
  async exec(
    target: Target,
    argv: readonly string[],
    input?: Uint8Array,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<Output> {
    const rest = execCommand(target, input);
    const command = this.command("exec", rest);
    command.push(...args(argv));
    return this.output(command, input, options.signal);
  }

  /// A dropped Rust future signals cancellation. An admin's request may have gone away.
  /// Cancellation kills the `kubectl logs` child, and the call rejects with the signal's reason.
  async logs(target: Target, lines: number, options: { signal?: AbortSignal | undefined } = {}): Promise<string> {
    const named = `deployment/${target.service}`;
    const tailLines = `--tail=${lines}`;
    const command = this.command("logs", [named, "-c", target.container, tailLines]);
    try {
      const out = await this.output(command, undefined, options.signal);
      return logText(out.stdout, out.stderr);
    } catch (error) {
      if (error instanceof RuntimeError) {
        return error.chain();
      }
      throw error;
    }
  }

  /// Pulls with `k3s crictl` when the daemon runs on a K3s node with access to its containerd;
  /// elsewhere the node pulls the image when the pod starts.
  async ensureImage(image: string, options: { signal?: AbortSignal | undefined } = {}): Promise<ImageState> {
    const { signal } = options;
    const inspect = args(["crictl", "inspecti", "--quiet", image]);
    let present = false;
    try {
      present = (await output(this.program, inspect, undefined, SHORT_MS, { signal })).success();
    } catch (error) {
      if (!(error instanceof RuntimeError)) {
        throw error;
      }
    }
    if (present) {
      return ImageState.Present;
    }
    log.info("pulling on the K3s node", { image: dbg(image) });
    const pull = args(["crictl", "pull", image]);
    let pulled: Output | RuntimeError;
    try {
      pulled = await output(this.program, pull, undefined, PULL_MS, { signal });
    } catch (error) {
      if (!(error instanceof RuntimeError)) {
        throw error;
      }
      pulled = error;
    }
    return pulledState(image, pulled);
  }

  async endpoints(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<Endpoint[]> {
    const { signal } = options;
    await this.ensureNamespace(signal);
    const front = service(spec, this.namespace, this.access);
    await this.apply(front === undefined ? [] : [front], signal);
    const found = await this.service(spec.name, signal);
    return serviceEndpoints(found, spec.name, this.access, this.nodeAddress);
  }
}

/// Reads `kubectl get deployment … --ignore-not-found -o json`: nothing when it printed nothing.
export function parseOptional(found: string, command: string): FoundDeployment | undefined {
  if (found.trim().length === 0) {
    return undefined;
  }
  try {
    return deserializeJsonText(found, foundDeployment);
  } catch (source) {
    throw new RuntimeError({ kind: "Answer", command, source });
  }
}

export function namespace(name: string): Value {
  return sorted({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: sorted({ name, labels: sorted({ [MANAGER_LABEL]: MANAGER }) }),
  });
}

function labels(name: string): Value {
  return sorted({ [NAME_LABEL]: name, [MANAGER_LABEL]: MANAGER });
}

function metadata(name: string, ns: string): Record<string, Value> {
  return sorted({ name, namespace: ns, labels: labels(name) });
}

/// The Secret name of a service.
export function secretName(serviceName: string): string {
  return `${serviceName}-env`;
}

/// The key of a container's secret variable in the service's Secret.
function secretKey(containerName: string, key: string): string {
  return `${containerName}.${key}`;
}

/// The service's Secret, holding every container's secret environment, or `undefined` without any.
export function secret(spec: ServiceSpec, ns: string): Value | undefined {
  const data: Record<string, Value> = {};
  let any = false;
  for (const one of spec.containers) {
    for (const [key, value] of one.secretEnv) {
      data[secretKey(one.name, key)] = Buffer.from(value.expose(), "utf8").toString("base64");
      any = true;
    }
  }
  if (!any) {
    return undefined;
  }
  return sorted({
    apiVersion: "v1",
    kind: "Secret",
    metadata: sorted({ name: secretName(spec.name), namespace: ns, labels: labels(spec.name) }),
    type: "Opaque",
    data: sorted(data),
  });
}

export function claim(name: string, sizeGib: number, ns: string, storageClass: string | undefined): Value {
  const fields: Record<string, Value> = {
    accessModes: ["ReadWriteOnce"],
    resources: sorted({ requests: sorted({ storage: `${sizeGib}Gi` }) }),
  };
  if (storageClass !== undefined) {
    fields["storageClassName"] = storageClass;
  }
  return sorted({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: metadata(name, ns),
    spec: sorted(fields),
  });
}

/// The Service in front of the pod, or `undefined` for a service without ports.
export function service(spec: ServiceSpec, ns: string, access: Access): Value | undefined {
  if (spec.ports.length === 0) {
    return undefined;
  }
  const kind = access === "cluster_ip" ? "ClusterIP" : "NodePort";
  const ports = spec.ports.map((port) =>
    sorted({ name: port.name, port: port.port, targetPort: port.port, protocol: "TCP" }),
  );
  return sorted({
    apiVersion: "v1",
    kind: "Service",
    metadata: metadata(spec.name, ns),
    spec: sorted({ type: kind, selector: sorted({ [NAME_LABEL]: spec.name }), ports }),
  });
}

function probe(found: Probe): Value {
  const action =
    found.kind === "Http"
      ? { httpGet: sorted({ path: found.path, port: found.port }) }
      : { tcpSocket: sorted({ port: found.port }) };
  return sorted({ periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 3, ...action });
}

function container(serviceName: string, one: Container): Value {
  const env: Value[] = one.env.map(([key, value]) => sorted({ name: key, value }));
  for (const [key] of one.secretEnv) {
    env.push(
      sorted({
        name: key,
        valueFrom: sorted({
          secretKeyRef: sorted({ name: secretName(serviceName), key: secretKey(one.name, key) }),
        }),
      }),
    );
  }
  const fields: Record<string, Value> = {
    name: one.name,
    image: one.image,
    imagePullPolicy: "IfNotPresent",
  };
  if (one.args.length > 0) {
    fields["args"] = [...one.args];
  }
  if (env.length > 0) {
    fields["env"] = env;
  }
  if (one.mounts.length > 0) {
    fields["volumeMounts"] = one.mounts.map((mount) => sorted({ name: mount.volume, mountPath: mount.path }));
  }
  if (one.hostPorts.length > 0) {
    fields["ports"] = one.hostPorts.map((host) =>
      sorted({ containerPort: host.port, hostPort: host.port, protocol: host.protocol.toUpperCase() }),
    );
  }
  if (one.readiness !== undefined) {
    fields["readinessProbe"] = probe(one.readiness);
  }
  if (one.memoryMib !== undefined) {
    const mib = one.memoryMib;
    fields["resources"] = sorted({
      limits: sorted({ memory: `${mib}Mi` }),
      requests: sorted({ memory: `${Math.max(Math.floor(mib / 4), 1)}Mi` }),
    });
  }
  return sorted(fields);
}

/// The Deployment: one replica, replaced rather than rolled so two copies never share the data,
/// without service links so no `<NAME>_PORT` variables reach the containers.
export function deployment(spec: ServiceSpec, fingerprint: string, ns: string): Value {
  const pod: Record<string, Value> = { enableServiceLinks: false };
  if (spec.hostname !== undefined) {
    pod["hostname"] = spec.hostname;
  }
  if (spec.hostAliases.length > 0) {
    pod["hostAliases"] = spec.hostAliases.map((alias) => sorted({ ip: alias.ip, hostnames: [...alias.hostnames] }));
  }
  pod["containers"] = spec.containers.map((one) => container(spec.name, one));
  if (spec.volumes.length > 0) {
    pod["volumes"] = spec.volumes.map((volume) =>
      sorted({ name: volume.name, persistentVolumeClaim: sorted({ claimName: volume.name }) }),
    );
  }
  const meta = metadata(spec.name, ns);
  meta["annotations"] = sorted({ [SPEC_ANNOTATION]: fingerprint });
  return sorted({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: sorted(meta),
    spec: sorted({
      replicas: 1,
      strategy: sorted({ type: "Recreate" }),
      selector: sorted({ matchLabels: sorted({ [NAME_LABEL]: spec.name }) }),
      template: sorted({
        metadata: sorted({ labels: labels(spec.name), annotations: sorted({ [SPEC_ANNOTATION]: fingerprint }) }),
        spec: sorted(pod),
      }),
    }),
  });
}

/// Where the daemon reaches each port of a Service: its cluster IP, or the node address and node port.
export function serviceEndpoints(found: FoundService, name: string, access: Access, node: IpAddr): Endpoint[] {
  const missing = (what: string): RuntimeError => new RuntimeError({ kind: "NoAddress", service: name, what });
  if (access === "cluster_ip") {
    const raw = found.spec.clusterIP;
    const ip = raw === undefined ? null : parseIpAddr(raw);
    if (ip === null) {
      throw missing("cluster IP");
    }
    return found.spec.ports.map((port) => ({ name: port.name, addr: SocketAddr.of(ip, port.port) }));
  }
  return found.spec.ports.map((port) => {
    if (port.nodePort === undefined) {
      throw missing("node port");
    }
    return { name: port.name, addr: SocketAddr.of(node, port.nodePort) };
  });
}

/// What a `crictl pull` means: pulled, or left to the node when this machine cannot pull.
export function pulledState(image: string, pulled: Output | RuntimeError): ImageState {
  let error: string;
  if (pulled instanceof RuntimeError) {
    error = pulled.chain();
  } else if (pulled.success()) {
    return ImageState.Pulled;
  } else {
    error = tail(pulled.stderr);
  }
  log.info("cannot pull on this machine, the K3s node pulls it", { image: dbg(image), error });
  return ImageState.ByCluster;
}

export function health(found: FoundDeployment | undefined): Health {
  if (found === undefined) {
    return Health.Missing;
  }
  if (found.spec.replicas === 0) {
    return Health.Stopped;
  }
  if ((found.status.readyReplicas ?? 0) > 0) {
    return Health.Ready;
  }
  return Health.Starting;
}

export function keep(found: FoundDeployment | undefined, fingerprint: string, policy: Policy): boolean {
  if (found === undefined) {
    return false;
  }
  const scaledUp = found.spec.replicas !== 0;
  switch (policy) {
    case Policy.IfStopped:
      return scaledUp;
    case Policy.IfChanged:
      return scaledUp && entry(found.metadata.annotations, SPEC_ANNOTATION) === fingerprint;
    case Policy.Always:
      return false;
  }
}

export function execCommand(target: Target, input: Uint8Array | undefined): string[] {
  const rest: string[] = [];
  if (input !== undefined) {
    rest.push("-i");
  }
  rest.push(`deployment/${target.service}`, "-c", target.container, "--");
  return rest;
}
