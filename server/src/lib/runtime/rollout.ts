//! Whether a `Deployment`'s rollout has finished: its newest pod generation alone is ready, and the Service
//! sends only to it. Until then a health check through the Service may still reach the pod being replaced.
//!
//! This file also declares how the `kubectl … -o json` answers are read: the derived types as core serde schemas
//! (core/serde), read with `deserializeJsonText` (`serde_json::from_str`), so a bad answer fails with the same
//! `serde_json::Error` text (`… at line L column C`) the Rust server put in `RuntimeError::Answer`.

import { z } from "zod";
import {
  bool,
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
/// `pod` names one of them. `Waiting`: not yet, and why (Rust's `Waiting(String)`).
export type Rollout = { kind: "Done"; pod: string } | { kind: "Waiting"; reason: string };

export const Rollout = {
  Done(pod: string): Rollout {
    return { kind: "Done", pod };
  },
  Waiting(reason: string): Rollout {
    return { kind: "Waiting", reason };
  },
} as const;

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
  status: PodStatus;
}

export interface PodStatus {
  phase: string;
  conditions: Condition[];
}

export interface Condition {
  /// Rust's `kind` (`#[serde(rename = "type")]`).
  type: string;
  status: string;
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
  const controller = controllerWaits(deployment);
  if (controller !== undefined) {
    return waiting(controller);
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
  const set = sets.find((one) => entry(one.metadata.annotations, REVISION) === revision);
  const hash = set === undefined ? undefined : entry(set.metadata.labels, TEMPLATE_HASH);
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
      return { ok: false, why: `pod ${name} is not ready` };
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

const conditionSchema = defaulted(z.object({ type: string(), status: string() }), "Condition");

/// Reads a `Pod`.
export const podSchema = defaulted(
  z.object({
    metadata: metaSchema,
    status: defaulted(z.object({ phase: string(), conditions: z.array(conditionSchema) }), "PodStatus"),
  }),
  "Pod",
);

const targetRefSchema = defaulted(z.object({ kind: string(), name: string() }), "TargetRef");

/// Reads an `EndpointSlice`.
export const endpointSliceSchema = defaulted(
  z.object({
    endpoints: z.array(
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

/// Reads a `List<T>` (`#[serde(default = "Vec::new")] items`).
export function listSchema<S extends z.ZodType>(item: S) {
  return serde(z.object({ items: serde(z.array(item), { default: true }) }), { name: "List" });
}

// Checks that each schema's output is the interface above.
const shapesMatch: [
  z.output<typeof deploymentSchema> extends Deployment ? true : never,
  z.output<typeof replicaSetSchema> extends ReplicaSet ? true : never,
  z.output<typeof podSchema> extends Pod ? true : never,
  z.output<typeof endpointSliceSchema> extends EndpointSlice ? true : never,
] = [true, true, true, true];
void shapesMatch;
