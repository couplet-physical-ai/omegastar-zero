//! A namespace of a K3s cluster, driven through the `k3s` command.
//! Each service gets a Deployment (one replica, `Recreate` unless the spec asks for a surge), a Service, a Secret
//! and volume claims, applied server-side from manifests on standard input.
//! On a K3s node the backend pulls a service's images with K3s's bundled `crictl` before it replaces the service,
//! so a rollout waits only for the old pod to stop, and a failed pull leaves the running service alone.

import { closeSync, fchmodSync, openSync, rmSync } from "node:fs";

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
import { args, label, logText, lossy, Output, output, run, tail } from "./command.ts";
import { RuntimeError } from "./error.ts";
import * as rollout from "./rollout.ts";
import { entry, type List } from "./rollout.ts";
import { Applied, type Backend, type Endpoint, Health, ImageState, Policy } from "./runtime.ts";
import {
  type Container,
  fingerprint as specFingerprint,
  initContainers,
  type Probe,
  serviceImages,
  type ServiceSpec,
  type Target,
} from "./spec.ts";

const log = logger("omz_runtime::k3s");

const SHORT_MS = 120_000;
const PULL_MS = 3_600_000;
/// How long deleting claims may wait for the pod that used them to go.
const REMOVE_MS = 600_000;
/// The default time limit of `execToFile` and `execFromFile`, which copy whole volumes.
export const STREAM_MS = 24 * 3_600_000;
/// What `execToFile` and `execFromFile` keep of the output they do not stream: its last MiB.
export const KEPT_BYTES = 1024 * 1024;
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
  spec: { replicas?: number | undefined; strategy?: { type?: string | undefined } | undefined };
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
    spec: defaulted(
      z.object({ replicas: u32().optional(), strategy: z.object({ type: string().optional() }).optional() }),
      "DeploymentSpec",
    ),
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

/// What the backends of one cluster namespace learned about it, kept for the life of the process: engines ask
/// every minute, and `Runtime.fromConfig` makes a new `K3s` for each call. A NotFound answer from the cluster drops
/// all of it, so the next call reads the cluster again.
interface Known {
  /// The namespace exists, or the role may not read namespaces and takes it to exist.
  namespace: boolean;
  /// By Service name: the Service manifest last applied, and the Service read back since (`undefined` until then)
  /// with when it was read.
  services: Map<string, { manifest: string; found: FoundService | undefined; at: number }>;
  /// By redirect name: the manifests last applied, or `undefined` once it was removed, with when.
  redirects: Map<string, { text: string | undefined; at: number }>;
}

const KNOWN = new Map<string, Known>();

/// How long a Service read back or a redirect applied counts as current.
/// After that, the next call looks at the cluster again.
/// So a Service or redirect deleted behind this process's back comes back within this time.
export const KNOWN_FRESH = { ms: 5 * 60_000 };

/// Whether something this process learned at `at` still counts as current.
function fresh(at: number): boolean {
  return Date.now() - at < KNOWN_FRESH.ms;
}

/// kubectl's answer for an object or namespace that does not exist.
const NOT_FOUND = /Error from server \(NotFound\)/;
/// kubectl's answer for a role that may not do what it asked.
const FORBIDDEN = /Error from server \(Forbidden\)/;

/// Whether `error` is a kubectl that answered NotFound.
function notFound(error: unknown): boolean {
  return error instanceof RuntimeError && error.variant.kind === "Failed" && NOT_FOUND.test(error.variant.output);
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

  /// What this process knows about the namespace, shared by every backend with the same program, credentials
  /// and namespace.
  private known(): Known {
    const key = JSON.stringify([this.program, this.config, this.namespace]);
    let known = KNOWN.get(key);
    if (known === undefined) {
      known = { namespace: false, services: new Map(), redirects: new Map() };
      KNOWN.set(key, known);
    }
    return known;
  }

  /// Drops what this process knows about the namespace.
  private forget(): void {
    KNOWN.delete(JSON.stringify([this.program, this.config, this.namespace]));
  }

  private async run(command: readonly string[], input: Uint8Array | undefined, signal?: AbortSignal): Promise<string> {
    try {
      return await run(this.program, command, input, SHORT_MS, { signal });
    } catch (error) {
      if (notFound(error)) {
        this.forget();
      }
      throw error;
    }
  }

  private async output(
    command: readonly string[],
    input: Uint8Array | undefined,
    signal?: AbortSignal,
  ): Promise<Output> {
    const out = await output(this.program, command, input, SHORT_MS, { signal });
    if (!out.success() && NOT_FOUND.test(lossy(out.stderr))) {
      this.forget();
    }
    return out;
  }

  /// Applies `items` server-side as one list, taking over fields others changed (such as a manual scale).
  /// When the namespace went since this process last looked, it is made again and the list applied once more.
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
    const text = manifestText(list);
    try {
      await this.run(command, text, signal);
    } catch (error) {
      if (!notFound(error)) {
        throw error;
      }
      await this.ensureNamespace(signal);
      await this.run(command, text, signal);
    }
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
  /// Once it exists, or the role may not read it, this process asks no more until the cluster answers NotFound.
  private async ensureNamespace(signal?: AbortSignal): Promise<void> {
    const known = this.known();
    if (known.namespace) {
      return;
    }
    const command = this.clusterCommand(["get", "namespace", this.namespace, "--ignore-not-found", "-o", "name"]);
    const out = await this.output(command, undefined, signal);
    if (!out.success()) {
      log.info("cannot read the namespace, taking it to exist", {
        namespace: this.namespace,
        error: tail(out.stderr),
      });
      // Any other failure, such as a cluster still starting, is asked again next time.
      known.namespace = FORBIDDEN.test(lossy(out.stderr));
      return;
    }
    if (out.text().length === 0) {
      await this.createNamespace(signal);
    }
    known.namespace = true;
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
  /// The four reads run at once; the call ends when all of them have.
  /// `options.signal`: see `Backend`.
  async rollout(name: string, options: { signal?: AbortSignal | undefined } = {}): Promise<rollout.Rollout> {
    const { signal } = options;
    const command = this.command("get", ["deployment", name, "--ignore-not-found", "-o", "json"]);
    const selector = `${NAME_LABEL}=${name}`;
    const sliceSelector = `kubernetes.io/service-name=${name}`;
    const [found, sets, pods, slices] = await settled([
      this.run(command, undefined, signal),
      this.list("replicaset", selector, rollout.replicaSetSchema, signal),
      this.list("pod", selector, rollout.podSchema, signal),
      this.list("endpointslice", sliceSelector, rollout.endpointSliceSchema, signal).catch((error: unknown) => {
        if (!(error instanceof RuntimeError)) {
          throw error;
        }
        log.info("cannot read the endpoint slices", { service: dbg(name), error: error.chain() });
        return undefined;
      }),
    ] as const);
    const current = found.trim().length === 0 ? undefined : this.parse(command, found, rollout.deploymentSchema);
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
      items.push(claim(volume.name, volume.sizeGib, this.namespace, volume.storageClass ?? this.storageClass));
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
      // The running pod stays. Only the way a later change replaces it may differ, which a patch of the strategy
      // alone sets: the pod template is left as it is, so no pod restarts.
      const patch = strategyPatch(found, spec);
      if (patch !== undefined) {
        log.info("setting the rollout", { service: spec.name, namespace: this.namespace });
        await this.run(this.command("patch", [`deployment/${spec.name}`, "--type", "merge", "-p", patch]), undefined, signal);
      }
      return Applied.Kept;
    }
    await this.pullAll(spec, signal);
    log.info("applying", { service: spec.name, namespace: this.namespace });
    // The apply may make the Service anew, with a new address: `endpoints` reads it again.
    this.known().services.delete(spec.name);
    await this.apply(this.manifests(spec, print), signal);
    const front = service(spec, this.namespace, this.access);
    if (front !== undefined) {
      this.known().services.set(spec.name, { manifest: JSON.stringify(front), found: undefined, at: 0 });
    }
    const unchanged = (found === undefined ? undefined : entry(found.metadata.annotations, SPEC_ANNOTATION)) === print;
    if (policy === Policy.Always && unchanged) {
      const target = `deployment/${spec.name}`;
      await this.run(this.command("rollout", ["restart", target]), undefined, signal);
    }
    return Applied.Created;
  }

  /// Makes every image of `spec` available on the node before anything is replaced, all at once.
  /// A failed pull rejects once every pull has ended, so the running service is left as it is.
  private async pullAll(spec: ServiceSpec, signal: AbortSignal | undefined): Promise<void> {
    const wanted = [...new Set(serviceImages(spec))];
    const pulls = await Promise.allSettled(wanted.map((image) => this.ensureImage(image, { signal })));
    for (const pull of pulls) {
      if (pull.status === "rejected") {
        throw pull.reason;
      }
    }
  }

  async stop(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const target = `deployment/${spec.name}`;
    await this.run(this.command("scale", [target, "--replicas=0"]), undefined, options.signal);
  }

  async remove(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const selector = `${NAME_LABEL}=${spec.name}`;
    const command = this.command("delete", ["deployment,service,secret", "-l", selector, "--ignore-not-found"]);
    this.known().services.delete(spec.name);
    try {
      await this.run(command, undefined, options.signal);
    } finally {
      // Also what an `endpoints` call learned while the delete ran.
      this.known().services.delete(spec.name);
    }
  }

  /// Deletes the volume claims of `spec`, and with them their data when the storage class deletes on release
  /// (`local-path` does). Only claims this runtime made under the spec's volume names go; other services'
  /// claims stay. Call it after `remove`: a claim a pod still uses goes only once the pod has, and the call
  /// waits for that (at most ten minutes).
  async removeVolumes(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const selector = volumeSelector(spec);
    if (selector === undefined) {
      return;
    }
    const command = this.command("delete", ["persistentvolumeclaim", "-l", selector, "--ignore-not-found"]);
    await run(this.program, command, undefined, REMOVE_MS, { signal: options.signal });
  }

  /// Sends the traffic that pods and the node address to `redirect.from` to `redirect.to` instead: a Service
  /// without a selector whose external IP is `from` and whose one endpoint is `to`. For a server whose public
  /// address its own pods cannot reach, such as a cloud's public IP or a NAT without hairpin.
  /// The same redirect applied before in this process is left as it is.
  async ensureRedirect(redirect: Redirect, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const { signal } = options;
    signal?.throwIfAborted();
    const manifests = redirectManifests(this.namespace, redirect);
    const text = JSON.stringify(manifests);
    const redirects = this.known().redirects;
    const had = redirects.get(redirect.name);
    if (had !== undefined && had.text === text && fresh(had.at)) {
      return;
    }
    redirects.delete(redirect.name);
    await this.ensureNamespace(signal);
    await this.apply(manifests, signal);
    this.known().redirects.set(redirect.name, { text, at: Date.now() });
  }

  /// Removes the redirect `name`; a missing one is fine.
  /// A redirect this process removed, and has not applied since, is not removed again.
  async removeRedirect(name: string, options: { signal?: AbortSignal | undefined } = {}): Promise<void> {
    const { signal } = options;
    signal?.throwIfAborted();
    const redirects = this.known().redirects;
    const had = redirects.get(name);
    if (had !== undefined && had.text === undefined && fresh(had.at)) {
      return;
    }
    const selector = `${MANAGER_LABEL}=${MANAGER},${NAME_LABEL}=${name}`;
    const command = this.command("delete", ["service,endpointslice", "-l", selector, "--ignore-not-found"]);
    redirects.delete(name);
    await this.run(command, undefined, signal);
    this.known().redirects.set(name, { text: undefined, at: Date.now() });
  }

  async health(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<Health> {
    return health(await this.deployment(spec.name, options.signal));
  }

  /// Runs `argv` in a container and writes its standard output into `file`, for an archive of a volume. The output
  /// goes straight from the `kubectl exec` child to the file, so no copy of it passes through memory.
  /// `file` is created or truncated, readable by its owner only. Answers the exit code and the end of standard
  /// error; the answer's `stdout` is empty. A non-zero exit is not an error and leaves `file` for the caller.
  /// When the call fails (the command cannot start, `options.limitMs` passes, or `options.signal` aborts
  /// and the call rejects with its reason), the child is killed and `file` is removed.
  async execToFile(target: Target, argv: readonly string[], file: string, options: StreamOptions = {}): Promise<Output> {
    const command = this.command("exec", execCommand(target, undefined));
    command.push(...args(argv));
    const fd = openSync(file, "w", 0o600);
    let kept = false;
    try {
      fchmodSync(fd, 0o600);
      const out = await streamed(this.program, command, { stdin: "ignore", stdout: fd }, options);
      kept = true;
      return out;
    } finally {
      closeSync(fd);
      if (!kept) {
        rmSync(file, { force: true });
      }
    }
  }

  /// Runs `argv` in a container with `file` on its standard input, to unpack an archive into a volume.
  /// The `kubectl exec` child reads the file itself, so no copy of it passes through memory. Answers the exit code
  /// and the last MiB of standard output and standard error. A non-zero exit is not an error. Fails as `execToFile`.
  async execFromFile(target: Target, argv: readonly string[], file: string, options: StreamOptions = {}): Promise<Output> {
    const command = this.command("exec", ["-i", ...execCommand(target, undefined)]);
    command.push(...args(argv));
    const fd = openSync(file, "r");
    try {
      return await streamed(this.program, command, { stdin: fd, stdout: "pipe" }, options);
    } finally {
      closeSync(fd);
    }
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
  /// A pull that ran on the node and failed rejects with a `Pull` error:
  /// the node would fail the same way when it starts the pod.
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
    const here = pulled instanceof RuntimeError || pulled.success() ? true : await this.reachesContainerd(signal);
    return pulledState(image, pulled, here);
  }

  /// Whether `k3s crictl` reaches a container runtime on this machine: `crictl version` asks it for its version.
  /// It does not for a daemon off the cluster, or one that may not open K3s's containerd socket.
  private async reachesContainerd(signal: AbortSignal | undefined): Promise<boolean> {
    try {
      return (await output(this.program, args(["crictl", "version"]), undefined, SHORT_MS, { signal })).success();
    } catch (error) {
      if (!(error instanceof RuntimeError)) {
        throw error;
      }
      return false;
    }
  }

  /// The Service is applied only when this process has not applied the same one yet.
  /// `ensure` applies it with the rest of the service.
  /// It is read back once after that, until `remove` or a NotFound answer.
  async endpoints(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<Endpoint[]> {
    const { signal } = options;
    signal?.throwIfAborted();
    const front = service(spec, this.namespace, this.access);
    const manifest = JSON.stringify(front ?? null);
    const services = this.known().services;
    const had = services.get(spec.name);
    if (had?.manifest === manifest && had.found !== undefined && fresh(had.at)) {
      return serviceEndpoints(had.found, spec.name, this.access, this.nodeAddress);
    }
    const write = async (): Promise<void> => {
      services.delete(spec.name);
      await this.ensureNamespace(signal);
      await this.apply(front === undefined ? [] : [front], signal);
    };
    if (had?.manifest !== manifest) {
      await write();
    }
    let found: FoundService;
    try {
      found = await this.service(spec.name, signal);
    } catch (error) {
      // A Service this process wrote before and someone deleted since: write it again.
      if (!notFound(error) || had?.manifest !== manifest) {
        throw error;
      }
      await write();
      found = await this.service(spec.name, signal);
    }
    const endpoints = serviceEndpoints(found, spec.name, this.access, this.nodeAddress);
    this.known().services.set(spec.name, { manifest, found, at: Date.now() });
    return endpoints;
  }

  /// Where the daemon reaches each port of `spec`'s Service, read only: no namespace or Service is created
  /// or changed, and a missing Service has no endpoints. For status reads, which must leave the cluster as it is.
  async findEndpoints(spec: ServiceSpec, options: { signal?: AbortSignal | undefined } = {}): Promise<Endpoint[]> {
    const command = this.command("get", ["service", spec.name, "--ignore-not-found", "-o", "json"]);
    const found = await this.run(command, undefined, options.signal);
    if (found.trim().length === 0) {
      return [];
    }
    const read = this.parse(command, found, foundService);
    return serviceEndpoints(read, spec.name, this.access, this.nodeAddress);
  }
}

/// The values of `work` once every one of it has settled, or the first failure in its order.
/// Unlike `Promise.all`, no command still runs when the call fails.
async function settled<T extends readonly unknown[]>(work: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const outcomes = await Promise.allSettled(work);
  const values: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
    values.push(outcome.value);
  }
  return values as unknown as T;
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

/// Traffic to `from` goes to `to` (see `K3s.ensureRedirect`).
export interface Redirect {
  /// The Service's name, also its `omzero.io/service` label.
  name: string;
  from: { ip: IpAddr; port: number };
  to: { ip: IpAddr; port: number };
}

/// The Service and EndpointSlice of a redirect.
export function redirectManifests(ns: string, redirect: Redirect): Value[] {
  const port = "redirect";
  const front = sorted({
    apiVersion: "v1",
    kind: "Service",
    metadata: metadata(redirect.name, ns),
    spec: sorted({
      externalIPs: [redirect.from.ip],
      ports: [sorted({ name: port, port: redirect.from.port, protocol: "TCP", targetPort: redirect.to.port })],
    }),
  });
  const slice = sorted({
    apiVersion: "discovery.k8s.io/v1",
    kind: "EndpointSlice",
    metadata: sorted({
      name: redirect.name,
      namespace: ns,
      labels: sorted({
        [NAME_LABEL]: redirect.name,
        [MANAGER_LABEL]: MANAGER,
        "kubernetes.io/service-name": redirect.name,
        "endpointslice.kubernetes.io/managed-by": MANAGER,
      }),
    }),
    addressType: redirect.to.ip.includes(":") ? "IPv6" : "IPv4",
    endpoints: [sorted({ addresses: [redirect.to.ip], conditions: sorted({ ready: true }) })],
    ports: [sorted({ name: port, port: redirect.to.port, protocol: "TCP" })],
  });
  return [front, slice];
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
  for (const one of [...spec.containers, ...initContainers(spec)]) {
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

function probe(found: Probe, failureThreshold = 3): Value {
  const action =
    found.kind === "Http"
      ? { httpGet: sorted({ path: found.path, port: found.port }) }
      : { tcpSocket: sorted({ port: found.port }) };
  return sorted({ periodSeconds: 5, timeoutSeconds: 3, failureThreshold, ...action });
}

/// A startup probe gives a container ten minutes (120 checks, five seconds apart), such as an engine's first
/// start that sets up its data.
const STARTUP_CHECKS = 120;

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
  if (one.command !== undefined && one.command.length > 0) {
    fields["command"] = [...one.command];
  }
  if (one.startup !== undefined) {
    fields["startupProbe"] = probe(one.startup, STARTUP_CHECKS);
  }
  if (one.sidecar === true) {
    fields["restartPolicy"] = "Always";
  }
  if (one.drainSeconds !== undefined && one.drainSeconds > 0) {
    // The exec form. K3s's `sleep` action needs PodLifecycleSleepAction (on from 1.30 only), and OMZ keeps
    // whatever K3s a server already has. The image must hold a `sleep` program.
    fields["lifecycle"] = sorted({
      preStop: sorted({ exec: sorted({ command: ["sleep", String(one.drainSeconds)] }) }),
    });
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

/// The merge patch that gives the running Deployment `found` the surge rollout `spec` asks for, or `undefined`.
/// A Deployment made before its spec asked for a surge (v0.2.5 made every one `Recreate`) gets it this way.
/// A spec without a surge is never patched, so every other service's Deployment stays exactly as it was made.
export function strategyPatch(found: FoundDeployment | undefined, spec: ServiceSpec): string | undefined {
  const live = found?.spec.strategy?.type;
  if (spec.rollout !== "surge" || live === undefined || live === "RollingUpdate") {
    return undefined;
  }
  return JSON.stringify({ spec: { strategy: strategy(spec) } });
}

/// `Recreate` (stop, then start) unless the spec asks for a surge: one new pod beside the old, none taken away
/// before the new one is ready.
function strategy(spec: ServiceSpec): Value {
  if (spec.rollout === "surge") {
    return sorted({ type: "RollingUpdate", rollingUpdate: sorted({ maxSurge: 1, maxUnavailable: 0 }) });
  }
  return sorted({ type: "Recreate" });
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
  const init = initContainers(spec);
  if (init.length > 0) {
    pod["initContainers"] = init.map((one) => container(spec.name, one));
  }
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
      strategy: strategy(spec),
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

/// What a `crictl pull` means.
/// `Pulled` when it worked.
/// `ByCluster` when crictl cannot run on this machine, or reaches no container runtime here (`runtimeHere` false),
/// as for a daemon off the cluster: the node pulls the image itself.
/// A pull that ran here and failed, or did not finish in time, throws a `Pull` error with crictl's last line.
/// The registry refused it or could not be reached, and the node would get the same answer.
export function pulledState(image: string, pulled: Output | RuntimeError, runtimeHere = true): ImageState {
  if (pulled instanceof RuntimeError) {
    if (pulled.kind !== "Spawn") {
      throw new RuntimeError({ kind: "Pull", image, reason: pulled.message });
    }
    log.info("cannot run crictl on this machine, the K3s node pulls it", { image: dbg(image), error: pulled.chain() });
    return ImageState.ByCluster;
  }
  if (pulled.success()) {
    return ImageState.Pulled;
  }
  if (!runtimeHere) {
    log.info("crictl reaches no container runtime here, the K3s node pulls it", {
      image: dbg(image),
      error: tail(pulled.stderr),
    });
    return ImageState.ByCluster;
  }
  throw new RuntimeError({ kind: "Pull", image, reason: crictlReason(pulled) });
}

/// The last line crictl wrote, without its logger's prefix:
/// `time="…" level=fatal msg="…"`, or `FATA[0001] …` in older releases.
/// It holds the registry's answer, such as `… 429 Too Many Requests`.
export function crictlReason(pulled: Output): string {
  const printed = `${lossy(pulled.stderr)}\n${lossy(pulled.stdout)}`;
  const lines = printed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  const last = lines.findLast((line) => /\blevel=(fatal|error)\b|^(FATA|ERRO)\[/.test(line)) ?? lines.at(-1);
  if (last === undefined) {
    return `crictl exited with code ${pulled.code ?? "none"}`;
  }
  const logged = /\bmsg="((?:[^"\\]|\\.)*)"/.exec(last)?.[1];
  if (logged !== undefined) {
    return logged.replace(/\\(.)/g, "$1");
  }
  return last.replace(/^(FATA|ERRO)\[\d+\]\s*/, "");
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

/// The label selector of the claims of `spec`: made by this runtime, under one of its volume names (a claim
/// carries its own name as its service label). `undefined` for a spec without volumes.
export function volumeSelector(spec: ServiceSpec): string | undefined {
  if (spec.volumes.length === 0) {
    return undefined;
  }
  const names = spec.volumes.map((volume) => volume.name).join(",");
  return `${MANAGER_LABEL}=${MANAGER},${NAME_LABEL} in (${names})`;
}

/// Options of `execToFile` and `execFromFile`.
export interface StreamOptions {
  /// See `Backend`.
  signal?: AbortSignal | undefined;
  /// The time limit; `STREAM_MS` when unset.
  limitMs?: number | undefined;
}

/// The last `max` bytes `stream` gives, reading all of it while holding about `max` bytes.
export async function lastBytes(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    total += chunk.length;
    let first = chunks[0];
    while (first !== undefined && chunks.length > 1 && total - first.length >= max) {
      chunks.shift();
      total -= first.length;
      first = chunks[0];
    }
  }
  const all = Buffer.concat(chunks);
  return new Uint8Array(all.subarray(Math.max(all.length - max, 0)));
}

/// Runs `program argv` with its standard input and output on the given file descriptors, which the child uses
/// directly. Returns its exit code with the end of what it printed on pipes. Fails as `output` does:
/// a time limit (`options.limitMs`, default `STREAM_MS`) or an aborted `options.signal` kills the child.
export async function streamed(
  program: string,
  argv: readonly string[],
  io: { stdin: number | "ignore"; stdout: number | "pipe" },
  options: StreamOptions = {},
): Promise<Output> {
  const { signal } = options;
  const limitMs = options.limitMs ?? STREAM_MS;
  signal?.throwIfAborted();
  const command = label(program, argv);
  const started = performance.now();
  let child: Bun.Subprocess<number | "ignore", number | "pipe", "pipe">;
  try {
    child = Bun.spawn([program, ...argv], {
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: "pipe",
      timeout: limitMs,
      killSignal: "SIGKILL",
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (source) {
    throw new RuntimeError({ kind: "Spawn", command, source });
  }
  const piped = child.stdout;
  const printed = Promise.all([
    piped instanceof ReadableStream ? lastBytes(piped, KEPT_BYTES) : Promise.resolve(new Uint8Array()),
    lastBytes(child.stderr, KEPT_BYTES),
  ]);
  await child.exited;
  const timedOut = child.signalCode === "SIGKILL" && performance.now() - started >= limitMs;
  if (signal?.aborted === true || timedOut) {
    printed.catch(() => undefined);
    if (signal?.aborted === true) throw signal.reason;
    throw new RuntimeError({ kind: "Timeout", command, seconds: Math.floor(limitMs / 1000) });
  }
  const [stdout, stderr] = await printed;
  return new Output({ code: child.exitCode ?? undefined, stdout, stderr });
}

export function execCommand(target: Target, input: Uint8Array | undefined): string[] {
  const rest: string[] = [];
  if (input !== undefined) {
    rest.push("-i");
  }
  rest.push(`deployment/${target.service}`, "-c", target.container, "--");
  return rest;
}
