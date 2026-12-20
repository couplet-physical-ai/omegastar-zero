//! Whether a `Deployment`'s rollout has finished: its newest pod generation alone is ready, and the Service
//! sends only to it. Until then a health check through the Service may still reach the pod being replaced.
//!
//! This file also declares how the `kubectl … -o json` answers are read: the derived types as core serde schemas
//! (core/serde), read with `deserializeJsonText` (`serde_json::from_str`), so a bad answer fails with the same
//! `serde_json::Error` text (`… at line L column C`) the Rust server put in `RuntimeError::Answer`.

import { z } from "zod";
import {
  bool,
  i32,
  serde,
  string,
  u32,
} from "../../core/index.ts";


/// The annotation the Deployment and its `ReplicaSets` carry their revision in.
const REVISION = "deployment.kubernetes.io/revision";
/// The label tying a pod to the `ReplicaSet`, and so the pod template, it came from.
const TEMPLATE_HASH = "pod-template-hash";

/// Where a rollout stands.
/// `Done`: the new pods are the only ones left, they are ready, and the Service sends to them alone;
/// `pod` names one of them.
/// `Waiting`: not yet, and why (Rust's `Waiting(String)`).
/// Its `fault` is set while K3s retries a problem that may still pass (see `Watch`).
/// `Failing`: a pod of the new revision cannot start, and waiting longer does not help.
export type Rollout =
  | { kind: "Done"; pod: string }
  | { kind: "Waiting"; reason: string; fault?: Fault | undefined }
  | ({ kind: "Failing" } & Fault);

export const Rollout = {
  Done(pod: string): Rollout {
    return { kind: "Done", pod };
  },
  Waiting(reason: string): Rollout {
    return { kind: "Waiting", reason };
  },
  Failing(fault: Fault): Rollout {
    return { kind: "Failing", ...fault };
  },
} as const;

/// Why a pod cannot start, by what K3s reports.
/// `ImagePull`: the node cannot download an image (`ErrImagePull`, `ImagePullBackOff`).
/// `CrashLoop`: a container keeps stopping (`CrashLoopBackOff` after `CRASHES` restarts or more).
/// `ContainerConfig`: K3s cannot set a container up, such as for a Secret key it does not find
/// (`CreateContainerConfigError`).
/// `InvalidImageName`: an image name K3s cannot read.
/// `Unschedulable`: no node takes the pod, such as for a volume claim that is not bound or too little memory.
export type Failure = "ImagePull" | "CrashLoop" | "ContainerConfig" | "InvalidImageName" | "Unschedulable";

/// A pod of the new revision that cannot start.
export interface Fault {
  reason: Failure;
  pod: string;
  /// The container, none for `Unschedulable`.
  container: string | undefined;
  /// The container's image, none for `Unschedulable`.
  image: string | undefined;
  /// What K3s says: the container's waiting message, or the scheduling condition's message.
  message: string;
  /// How often the container restarted.
  restarts: number;
  /// How the container last stopped, such as `OOMKilled` or `Error`, and its exit code.
  stopped: string | undefined;
  exitCode: number | undefined;
  /// The container's memory limit as K3s writes it, such as `4096Mi`.
  memory: string | undefined;
}

/// A container that keeps stopping fails the rollout once it restarted this often.
/// A service that starts before its database or broker answers may restart once or twice, then run.
export const CRASHES = 3;
/// The problems K3s retries on its own, which fail a rollout only once they last (see `Watch`).
const RETRIED: ReadonlySet<Failure> = new Set<Failure>(["ImagePull", "ContainerConfig", "Unschedulable"]);

/// The `items` of a `kubectl get … -o json` list.
export interface List<T> {
  items: T[];
}

/// Object metadata. `annotations` and `labels` are `BTreeMap<String, String>` (keys in byte order).
export interface Meta {
  name: string;
  generation?: bigint | undefined;
  annotations: Record<string, string>;
  labels: Record<string, string>;
  deletionTimestamp?: string | undefined;
}

/// The parts of a Deployment its rollout is read from.
export interface Deployment {
  metadata: Meta;
  spec: DeploymentSpec;
  status: DeploymentStatus;
}

export interface DeploymentSpec {
  replicas?: number | undefined;
}

export interface DeploymentStatus {
  observedGeneration?: bigint | undefined;
  replicas?: number | undefined;
  updatedReplicas?: number | undefined;
  readyReplicas?: number | undefined;
  availableReplicas?: number | undefined;
}

export interface ReplicaSet {
  metadata: Meta;
}

export interface Pod {
  metadata: Meta;
  /// The pod's containers with their memory limits; unset when the answer has none.
  spec?: PodSpec | undefined;
  status: PodStatus;
}

export interface PodSpec {
  containers: PodContainer[];
  initContainers: PodContainer[];
}

export interface PodContainer {
  name: string;
  resources: { limits: Record<string, string> };
}

export interface PodStatus {
  phase: string;
  conditions: Condition[];
  /// How each container is doing; unset until K3s placed the pod on a node.
  containerStatuses?: ContainerStatus[] | undefined;
  initContainerStatuses?: ContainerStatus[] | undefined;
}

export interface Condition {
  /// Rust's `kind` (`#[serde(rename = "type")]`).
  type: string;
  status: string;
  /// Such as `Unschedulable` on `PodScheduled`.
  reason?: string | undefined;
  message?: string | undefined;
}

/// How a container of a pod is doing.
export interface ContainerStatus {
  name: string;
  image: string;
  restartCount: number;
  /// What it is doing now: `waiting` (with a reason such as `ContainerCreating` or `CrashLoopBackOff`) when it
  /// does not run.
  state: { waiting?: Waiting | undefined };
  /// How its last run ended.
  lastState: { terminated?: Terminated | undefined };
}

export interface Waiting {
  reason: string;
  message: string;
}

export interface Terminated {
  reason: string;
  exitCode: number;
}

export interface EndpointSlice {
  endpoints: SliceEndpoint[];
}

export interface SliceEndpoint {
  conditions: EndpointConditions;
  targetRef?: TargetRef | undefined;
}

export interface EndpointConditions {
  ready?: boolean | undefined;
}

export interface TargetRef {
  kind: string;
  name: string;
}

/// `BTreeMap::get` on a map read from JSON (own keys only).
export function entry(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/// A pod that finished or was evicted runs nothing and no Service sends to it.
function ended(pod: Pod): boolean {
  return pod.status.phase === "Succeeded" || pod.status.phase === "Failed";
}

function ready(pod: Pod): boolean {
  return pod.status.conditions.some((condition) => condition.type === "Ready" && condition.status === "True");
}

function waiting(why: string): Rollout {
  return { kind: "Waiting", reason: why };
}

/// Where the rollout of `deployment` stands, from its `ReplicaSets`, its pods and its Service's endpoint slices.
/// The slices are `undefined` when it has no Service or they cannot be read.
export function state(
  deployment: Deployment | undefined,
  sets: readonly ReplicaSet[],
  pods: readonly Pod[],
  slices: readonly EndpointSlice[] | undefined,
): Rollout {
  if (deployment === undefined) {
    return waiting("the Deployment does not exist");
  }
  // Only once the controller took the current template in: until then the revision is the one being replaced.
  const seen = (deployment.status.observedGeneration ?? 0n) >= (deployment.metadata.generation ?? 0n);
  const hash = seen && deployment.spec.replicas !== 0 ? templateHash(deployment, sets) : undefined;
  const fault = hash === undefined ? undefined : faultOf(pods, hash);
  if (fault !== undefined) {
    return RETRIED.has(fault.reason) ? { kind: "Waiting", reason: faultText(fault), fault } : Rollout.Failing(fault);
  }
  const controller = controllerWaits(deployment);
  if (controller !== undefined) {
    const current = hash === undefined ? [] : pods.filter((pod) => entry(pod.metadata.labels, TEMPLATE_HASH) === hash);
    return waiting(`${controller}${current.map(waitingText).join("")}`);
  }
  const found = newPods(deployment, sets, pods);
  if (!found.ok) {
    return waiting(found.why);
  }
  const fresh = found.names;
  const service = slices === undefined ? undefined : serviceWaits(slices, fresh);
  if (service !== undefined) {
    return waiting(service);
  }
  const first = fresh[0];
  return first === undefined ? waiting("no pod of the new revision runs yet") : { kind: "Done", pod: first };
}

/// Why the Deployment's own status says the rollout is not over, if it does.
function controllerWaits(deployment: Deployment): string | undefined {
  const want = deployment.spec.replicas ?? 1;
  if (want === 0) {
    return "the Deployment is scaled to zero";
  }
  const generation = deployment.metadata.generation ?? 0n;
  if ((deployment.status.observedGeneration ?? 0n) < generation) {
    return `the Deployment controller has not seen generation ${generation} yet`;
  }
  const status = deployment.status;
  const counts: [string, number | undefined][] = [
    ["updated", status.updatedReplicas],
    ["ready", status.readyReplicas],
    ["available", status.availableReplicas],
  ];
  for (const [what, value] of counts) {
    const count = value ?? 0;
    if (count !== want) {
      return `${count} of ${want} pods ${what}`;
    }
  }
  const total = status.replicas ?? 0;
  return total !== want ? `${total} pods for ${want}: an old one is still there` : undefined;
}

/// The pod template hash of the Deployment's current revision, once its `ReplicaSet` exists.
function templateHash(deployment: Deployment, sets: readonly ReplicaSet[]): string | undefined {
  const revision = entry(deployment.metadata.annotations, REVISION);
  if (revision === undefined) {
    return undefined;
  }
  const set = sets.find((one) => entry(one.metadata.annotations, REVISION) === revision);
  return set === undefined ? undefined : entry(set.metadata.labels, TEMPLATE_HASH);
}

/// The first problem of a running pod of the current revision (template hash `hash`) that K3s reports.
function faultOf(pods: readonly Pod[], hash: string): Fault | undefined {
  for (const pod of pods) {
    if (ended(pod) || pod.metadata.deletionTimestamp !== undefined) {
      continue;
    }
    if (entry(pod.metadata.labels, TEMPLATE_HASH) !== hash) {
      continue;
    }
    const found = podFault(pod);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function podFault(pod: Pod): Fault | undefined {
  const name = pod.metadata.name;
  const placed = pod.status.conditions.find((condition) => condition.type === "PodScheduled");
  if (placed !== undefined && placed.status === "False" && placed.reason === "Unschedulable") {
    return {
      reason: "Unschedulable",
      pod: name,
      container: undefined,
      image: undefined,
      message: placed.message ?? "",
      restarts: 0,
      stopped: undefined,
      exitCode: undefined,
      memory: undefined,
    };
  }
  const statuses = [...(pod.status.initContainerStatuses ?? []), ...(pod.status.containerStatuses ?? [])];
  for (const status of statuses) {
    const reason = failureOf(status);
    if (reason === undefined) {
      continue;
    }
    const last = status.lastState.terminated;
    return {
      reason,
      pod: name,
      container: status.name,
      image: status.image,
      message: status.state.waiting?.message ?? "",
      restarts: status.restartCount,
      stopped: last?.reason,
      exitCode: last?.exitCode,
      memory: memoryLimit(pod, status.name),
    };
  }
  return undefined;
}

/// What the container's waiting reason means, if it is a problem.
function failureOf(status: ContainerStatus): Failure | undefined {
  switch (status.state.waiting?.reason) {
    case "ErrImagePull":
    case "ImagePullBackOff":
      return "ImagePull";
    case "CrashLoopBackOff":
      return status.restartCount >= CRASHES ? "CrashLoop" : undefined;
    case "CreateContainerConfigError":
      return "ContainerConfig";
    case "InvalidImageName":
      return "InvalidImageName";
    default:
      return undefined;
  }
}

function memoryLimit(pod: Pod, container: string): string | undefined {
  const spec = pod.spec;
  if (spec === undefined) {
    return undefined;
  }
  const found = [...spec.initContainers, ...spec.containers].find((one) => one.name === container);
  return found === undefined ? undefined : entry(found.resources.limits, "memory");
}

/// A fault in a few words, for a rollout that still waits on it.
function faultText(fault: Fault): string {
  const said = fault.message === "" ? "" : `: ${fault.message}`;
  switch (fault.reason) {
    case "Unschedulable":
      return `pod ${fault.pod} waits for a node${said}`;
    case "ImagePull":
      return `pod ${fault.pod}: ${fault.container ?? ""} cannot pull ${fault.image ?? "its image"}${said}`;
    default:
      return `pod ${fault.pod}: ${fault.container ?? ""} cannot start (${fault.reason})${said}`;
  }
}

/// What the containers of `pod` that do not run yet wait for, such as `zulip: ContainerCreating`.
function waitingText(pod: Pod): string {
  const statuses = [...(pod.status.initContainerStatuses ?? []), ...(pod.status.containerStatuses ?? [])];
  const waits = statuses.flatMap((status) => {
    const why = status.state.waiting?.reason;
    return why === undefined || why === "" ? [] : [`${status.name}: ${why}`];
  });
  return waits.length === 0 ? "" : ` (${waits.join(", ")})`;
}

/// How long a problem K3s retries on its own must last before the rollout counts as failing.
/// K3s tries a failed pull again after 10 s, 20 s, then 40 s, each at its next check of the pod.
/// It checks every 10 s to 15 s, so this is about three retries.
export const SETTLE_MS = 90_000;

/// Follows a rollout across reads.
/// A problem K3s retries on its own fails the rollout only once it lasted `SETTLE_MS`.
/// Such problems are a failed pull (registry down, or a download limit), a container setting K3s cannot read yet,
/// and a pod no node takes, as while the node starts.
/// The pod's status shows only what holds now, not how often it failed.
export class Watch {
  #first: { key: string; at: number } | undefined;

  /// `read` as it is, or `Failing` once the same fault of the same pod and container lasted `SETTLE_MS`.
  /// `now` is in milliseconds, such as `performance.now()`.
  see(read: Rollout, now: number): Rollout {
    if (read.kind !== "Waiting" || read.fault === undefined) {
      this.#first = undefined;
      return read;
    }
    const fault = read.fault;
    const key = `${fault.reason} ${fault.pod} ${fault.container ?? ""}`;
    if (this.#first?.key !== key) {
      this.#first = { key, at: now };
    }
    return now - this.#first.at >= SETTLE_MS ? Rollout.Failing(fault) : read;
  }
}

/// The names of the ready pods of the Deployment's current revision, or why other pods are still around.
function newPods(
  deployment: Deployment,
  sets: readonly ReplicaSet[],
  pods: readonly Pod[],
): { ok: true; names: string[] } | { ok: false; why: string } {
  const revision = entry(deployment.metadata.annotations, REVISION);
  if (revision === undefined) {
    return { ok: false, why: "the Deployment has no revision yet" };
  }
  const hash = templateHash(deployment, sets);
  if (hash === undefined) {
    return { ok: false, why: `no ReplicaSet for revision ${revision} yet` };
  }
  const names: string[] = [];
  for (const pod of pods.filter((one) => !ended(one))) {
    const name = pod.metadata.name;
    if (pod.metadata.deletionTimestamp !== undefined) {
      return { ok: false, why: `pod ${name} is terminating` };
    }
    if (entry(pod.metadata.labels, TEMPLATE_HASH) !== hash) {
      return { ok: false, why: `old pod ${name} is still there` };
    }
    if (!ready(pod)) {
      return { ok: false, why: `pod ${name} is not ready${waitingText(pod)}` };
    }
    names.push(name);
  }
  if (names.length === 0) {
    return { ok: false, why: "no pod of the new revision runs yet" };
  }
  const want = deployment.spec.replicas ?? 1;
  if (names.length !== want) {
    return { ok: false, why: `${names.length} of ${want} new pods ready` };
  }
  return { ok: true, names };
}

/// Why the Service may still send a request to a pod other than `fresh`, if it may.
function serviceWaits(slices: readonly EndpointSlice[], fresh: readonly string[]): string | undefined {
  let serving = false;
  for (const slice of slices) {
    for (const endpoint of slice.endpoints) {
      const target = endpoint.targetRef;
      if (target === undefined || target.kind !== "Pod") {
        continue;
      }
      if (!fresh.includes(target.name)) {
        return `the Service still sends to old pod ${target.name}`;
      }
      serving ||= endpoint.conditions.ready !== false;
    }
  }
  const first = fresh[0];
  if (first === undefined) {
    return undefined;
  }
  return serving ? undefined : `the Service does not send to pod ${first} yet`;
}

// The derived `Deserialize` of this file's types, as core serde schemas. Every struct is `#[serde(default)]`
// (`Default` derived), so a missing field is its type's default and unknown fields are skipped.

/// `#[serde(default)]` on a derived struct named `name`.
function defaulted<S extends z.ZodType>(schema: S, name: string): S {
  return serde(schema, { name, default: true });
}

/// `BTreeMap<String, String>`.
const stringMap = () => z.record(z.string(), string());
/// `Option<i64>`, as a bigint.
const optionI64 = () => serde(z.bigint(), { type: "i64" }).optional();

const metaSchema = defaulted(
  z.object({
    name: string(),
    generation: optionI64(),
    annotations: stringMap(),
    labels: stringMap(),
    deletionTimestamp: string().optional(),
  }),
  "Meta",
);

/// Reads a rollout `Deployment`.
export const deploymentSchema = defaulted(
  z.object({
    metadata: metaSchema,
    spec: defaulted(z.object({ replicas: u32().optional() }), "DeploymentSpec"),
    status: defaulted(
      z.object({
        observedGeneration: optionI64(),
        replicas: u32().optional(),
        updatedReplicas: u32().optional(),
        readyReplicas: u32().optional(),
        availableReplicas: u32().optional(),
      }),
      "DeploymentStatus",
    ),
  }),
  "Deployment",
);

/// Reads a `ReplicaSet`.
export const replicaSetSchema = defaulted(z.object({ metadata: metaSchema }), "ReplicaSet");

const conditionSchema = defaulted(
  z.object({ type: string(), status: string(), reason: string().optional(), message: string().optional() }),
  "Condition",
);

const podContainerSchema = defaulted(
  z.object({
    name: string(),
    resources: defaulted(z.object({ limits: z.record(z.string(), string()) }), "Resources"),
  }),
  "PodContainer",
);

const containerStatusSchema = defaulted(
  z.object({
    name: string(),
    image: string(),
    restartCount: u32(),
    state: defaulted(
      z.object({ waiting: defaulted(z.object({ reason: string(), message: string() }), "Waiting").optional() }),
      "State",
    ),
    lastState: defaulted(
      z.object({ terminated: defaulted(z.object({ reason: string(), exitCode: i32() }), "Terminated").optional() }),
      "LastState",
    ),
  }),
  "ContainerStatus",
);

/// Reads a `Pod`.
export const podSchema = defaulted(
  z.object({
    metadata: metaSchema,
    spec: defaulted(
      z.object({ containers: z.array(podContainerSchema), initContainers: z.array(podContainerSchema) }),
      "PodSpec",
    ).optional(),
    status: defaulted(
      z.object({
        phase: string(),
        conditions: z.array(conditionSchema),
        containerStatuses: z.array(containerStatusSchema).optional(),
        initContainerStatuses: z.array(containerStatusSchema).optional(),
      }),
      "PodStatus",
    ),
  }),
  "Pod",
);

const targetRefSchema = defaulted(z.object({ kind: string(), name: string() }), "TargetRef");

/// A list field Kubernetes writes without `omitempty`, such as a list's `items` or a slice's `endpoints`.
/// Empty, it comes as `null`, as in `"items": null` of a `kubectl get` that found nothing.
/// Missing and `null` both read as empty.
function emptyAsNull<S extends z.ZodType>(item: S) {
  return z
    .array(item)
    .nullish()
    .transform((found) => found ?? [])
    .default([]);
}

/// Reads an `EndpointSlice`.
export const endpointSliceSchema = defaulted(
  z.object({
    endpoints: emptyAsNull(
      defaulted(
        z.object({
          conditions: defaulted(z.object({ ready: bool().optional() }), "EndpointConditions"),
          targetRef: targetRefSchema.optional(),
        }),
        "SliceEndpoint",
      ),
    ),
  }),
  "EndpointSlice",
);

/// Reads a `List<T>` (`#[serde(default = "Vec::new")] items`; `null` items read as none too).
export function listSchema<S extends z.ZodType>(item: S) {
  return serde(z.object({ items: emptyAsNull(item) }), { name: "List" });
}

// Checks that each schema's output is the interface above.
const shapesMatch: [
  z.output<typeof deploymentSchema> extends Deployment ? true : never,
  z.output<typeof replicaSetSchema> extends ReplicaSet ? true : never,
  z.output<typeof podSchema> extends Pod ? true : never,
  z.output<typeof endpointSliceSchema> extends EndpointSlice ? true : never,
] = [true, true, true, true];
void shapesMatch;
