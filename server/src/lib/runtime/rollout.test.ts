import { describe, expect, test } from "bun:test";

import type { z } from "zod";
import {
  deserializeJsonText,
} from "../../core/index.ts";

import {
  type Deployment,
  deploymentSchema as readDeployment,
  type EndpointSlice,
  endpointSliceSchema,
  type Pod,
  podSchema as readPod,
  type ReplicaSet,
  replicaSetSchema,
  type Rollout,
  state,
} from "./rollout.ts";

/// How a test pod is doing.
type Phase = "Ready" | "Starting" | "Terminating" | "Evicted";

function read<S extends z.ZodType>(value: unknown, schema: S): z.output<S> {
  return deserializeJsonText(JSON.stringify(value), schema);
}

/// A Deployment at generation 2 and revision 2 whose controller has seen generation `observed`, with these
/// counts of pods in all, updated, ready and available.
function deployment(observed: number, counts: [number, number, number, number]): Deployment {
  const [replicas, updated, ready, available] = counts;
  return read(
    {
      metadata: { name: "omz-chat", generation: 2, annotations: { "deployment.kubernetes.io/revision": "2" } },
      spec: { replicas: 1 },
      status: {
        observedGeneration: observed,
        replicas,
        updatedReplicas: updated,
        readyReplicas: ready,
        availableReplicas: available,
      },
    },
    readDeployment,
  );
}

function done(): Deployment {
  return deployment(2, [1, 1, 1, 1]);
}

function sets(): ReplicaSet[] {
  return [
    read(
      {
        metadata: {
          name: "omz-chat-old",
          annotations: { "deployment.kubernetes.io/revision": "1" },
          labels: { "pod-template-hash": "old" },
        },
      },
      replicaSetSchema,
    ),
    read(
      {
        metadata: {
          name: "omz-chat-new",
          annotations: { "deployment.kubernetes.io/revision": "2" },
          labels: { "pod-template-hash": "new" },
        },
      },
      replicaSetSchema,
    ),
  ];
}

function pod(name: string, hash: string, phase: Phase): Pod {
  const metadata: Record<string, unknown> = { name, labels: { "pod-template-hash": hash } };
  if (phase === "Terminating") {
    metadata["deletionTimestamp"] = "2026-12-16T20:00:00Z";
  }
  const ready = phase === "Ready" || phase === "Terminating" ? "True" : "False";
  const running = phase === "Evicted" ? "Failed" : "Running";
  return read({ metadata, status: { phase: running, conditions: [{ type: "Ready", status: ready }] } }, readPod);
}

function newPod(): Pod[] {
  return [pod("omz-chat-new-a", "new", "Ready")];
}

function slice(pods: [string, boolean][]): EndpointSlice[] {
  const endpoints = pods.map(([name, ready]) => ({ conditions: { ready }, targetRef: { kind: "Pod", name } }));
  return [read({ endpoints }, endpointSliceSchema)];
}

function served(): EndpointSlice[] {
  return slice([["omz-chat-new-a", true]]);
}

function doneAtNewPod(): Rollout {
  return { kind: "Done", pod: "omz-chat-new-a" };
}

function expectWaits(rollout: Rollout, why: string): void {
  if (rollout.kind !== "Waiting" || !rollout.reason.includes(why)) {
    throw new Error(`expected waiting on ${JSON.stringify(why)}, got ${JSON.stringify(rollout)}`);
  }
}

describe("rollout", () => {
  test("done once the new pod alone is ready and served", () => {
    const service = served();
    expect(state(done(), sets(), newPod(), service)).toEqual(doneAtNewPod());
    // Without a Service there are no endpoints to check.
    expect(state(done(), sets(), newPod(), undefined)).toEqual(doneAtNewPod());
    // An evicted pod of the old revision does not hold the rollout up.
    const pods = [pod("omz-chat-old-b", "old", "Evicted"), pod("omz-chat-new-a", "new", "Ready")];
    expect(state(done(), sets(), pods, service)).toEqual(doneAtNewPod());
  });

  test("the deployment status must show the new generation rolled out", () => {
    const service = served();
    // The old pod still answers while the controller has not taken the new template in.
    const old = [pod("omz-chat-old-a", "old", "Ready")];
    const unseen = deployment(1, [1, 1, 1, 1]);
    expectWaits(state(unseen, sets(), old, service), "generation 2");
    const cases: [[number, number, number, number], string][] = [
      [[1, 0, 1, 1], "0 of 1 pods updated"],
      [[1, 1, 0, 0], "0 of 1 pods ready"],
      [[1, 1, 1, 0], "0 of 1 pods available"],
      [[2, 1, 1, 1], "old one"],
    ];
    for (const [counts, why] of cases) {
      const found = deployment(2, counts);
      expectWaits(state(found, sets(), newPod(), service), why);
    }
    expectWaits(state(undefined, [], [], undefined), "does not exist");
    const stopped = deployment(2, [0, 0, 0, 0]);
    stopped.spec.replicas = 0;
    expectWaits(state(stopped, [], [], undefined), "scaled to zero");
  });

  test("old or unready pods hold the rollout", () => {
    const service = served();
    const terminating = [pod("omz-chat-old-a", "old", "Terminating"), pod("omz-chat-new-a", "new", "Ready")];
    const found = done();
    expectWaits(state(found, sets(), terminating, service), "omz-chat-old-a is terminating");
    const old = [pod("omz-chat-old-a", "old", "Ready")];
    expectWaits(state(found, sets(), old, service), "old pod omz-chat-old-a");
    const starting = [pod("omz-chat-new-a", "new", "Starting")];
    expectWaits(state(found, sets(), starting, service), "not ready");
    expectWaits(state(found, sets(), [], service), "no pod");
    expectWaits(state(found, sets().slice(0, 1), newPod(), service), "revision 2");
  });

  test("the service must send to the new pod only", () => {
    const found = done();
    const stale = slice([
      ["omz-chat-old-a", false],
      ["omz-chat-new-a", true],
    ]);
    expectWaits(state(found, sets(), newPod(), stale), "still sends to old pod omz-chat-old-a");
    expectWaits(state(found, sets(), newPod(), []), "does not send");
    const unserved = slice([["omz-chat-new-a", false]]);
    expectWaits(state(found, sets(), newPod(), unserved), "does not send");
  });
});
