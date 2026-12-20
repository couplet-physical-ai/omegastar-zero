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
  listSchema,
  type Pod,
  podSchema as readPod,
  type ReplicaSet,
  replicaSetSchema,
  type Rollout,
  SETTLE_MS,
  state,
  Watch,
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

/// A pod of revision `hash` that is not ready, with these container statuses and conditions as kubectl prints them,
/// and a memory limit of 4096Mi on its `zulip` container.
function troubled(hash: string, statuses: unknown[], conditions: unknown[] = []): Pod {
  return read(
    {
      metadata: { name: `omz-chat-${hash}-a`, labels: { "pod-template-hash": hash } },
      spec: {
        containers: [
          { name: "zulip", image: "registry.example/zulip:2", resources: { limits: { memory: "4096Mi" } } },
          { name: "cache", image: "registry.example/cache:2" },
        ],
      },
      status: {
        phase: "Pending",
        conditions: [{ type: "Ready", status: "False" }, ...conditions],
        containerStatuses: statuses,
      },
    },
    readPod,
  );
}

/// The status of container `name` waiting for `reason` after `restarts` restarts.
function waitingOn(name: string, reason: string, restarts = 0, last?: { reason: string; exitCode: number }): unknown {
  const status: Record<string, unknown> = {
    name,
    image: `registry.example/${name}:2`,
    ready: false,
    restartCount: restarts,
    state: { waiting: { reason, message: `${reason} details` } },
  };
  if (last !== undefined) status["lastState"] = { terminated: { ...last, finishedAt: "2026-12-20T07:00:00Z" } };
  return status;
}

/// A Deployment rolling out revision 2 whose pods are not ready yet.
function rolling(): Deployment {
  return deployment(2, [1, 1, 0, 0]);
}

describe("failing rollouts", () => {
  test("a container that keeps stopping fails the rollout after three restarts", () => {
    const oom = { reason: "OOMKilled", exitCode: 137 };
    const found = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "CrashLoopBackOff", 3, oom)])], []);
    expect(found).toEqual({
      kind: "Failing",
      reason: "CrashLoop",
      pod: "omz-chat-new-a",
      container: "zulip",
      image: "registry.example/zulip:2",
      message: "CrashLoopBackOff details",
      restarts: 3,
      stopped: "OOMKilled",
      exitCode: 137,
      memory: "4096Mi",
    });
    // Two restarts may still be a slow start.
    const early = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "CrashLoopBackOff", 2, oom)])], []);
    expect(early.kind).toBe("Waiting");
    expect(early.kind === "Waiting" ? early.fault : "none").toBeUndefined();
  });

  test("an image name K3s cannot read fails at once", () => {
    const found = state(rolling(), sets(), [troubled("new", [waitingOn("cache", "InvalidImageName")])], []);
    expect(found).toMatchObject({ kind: "Failing", reason: "InvalidImageName", container: "cache", memory: undefined });
  });

  test("problems K3s retries wait, with the fault, until they last", () => {
    const cases: [unknown[], unknown[], string, string | undefined][] = [
      [[waitingOn("zulip", "ErrImagePull")], [], "ImagePull", "zulip"],
      [[waitingOn("zulip", "ImagePullBackOff")], [], "ImagePull", "zulip"],
      [[waitingOn("cache", "CreateContainerConfigError")], [], "ContainerConfig", "cache"],
      [
        [],
        [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/1 nodes are available" }],
        "Unschedulable",
        undefined,
      ],
    ];
    for (const [statuses, conditions, reason, container] of cases) {
      const found = state(rolling(), sets(), [troubled("new", statuses, conditions)], []);
      expect(found.kind).toBe("Waiting");
      expect(found.kind === "Waiting" ? found.fault : undefined).toMatchObject({ reason, container, pod: "omz-chat-new-a" });
    }
  });

  test("only pods of the revision the controller rolls out count", () => {
    const crashing = [waitingOn("zulip", "CrashLoopBackOff", 9)];
    // The old revision's pod keeps stopping while the new template rolls out to replace it.
    const old = state(rolling(), sets(), [troubled("old", crashing)], []);
    expect(old.kind).toBe("Waiting");
    // Before the controller took the new template in, the current revision is still the old one.
    const unseen = state(deployment(1, [1, 1, 0, 0]), sets(), [troubled("new", crashing)], []);
    expect(unseen.kind === "Waiting" ? unseen.fault : unseen).toBeUndefined();
    const stopped = rolling();
    stopped.spec.replicas = 0;
    expect(state(stopped, sets(), [troubled("new", crashing)], []).kind).toBe("Waiting");
  });

  test("a waiting pod names what its containers wait for", () => {
    const found = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "ContainerCreating")])], []);
    expect(found.kind === "Waiting" ? found.reason : "").toContain("ContainerCreating");
  });

  test("a retried problem fails the rollout once it lasted, and starts over when it changes", () => {
    const pull = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "ImagePullBackOff")])], []);
    const pulling = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "ContainerCreating")])], []);
    const other = state(rolling(), sets(), [troubled("new", [waitingOn("cache", "ErrImagePull")])], []);
    const watch = new Watch();
    expect(watch.see(pull, 1000).kind).toBe("Waiting");
    expect(watch.see(pull, 1000 + SETTLE_MS - 1).kind).toBe("Waiting");
    expect(watch.see(pull, 1000 + SETTLE_MS)).toMatchObject({ kind: "Failing", reason: "ImagePull", container: "zulip" });
    // A read without the fault, or a fault of another container, starts the count again.
    expect(watch.see(pulling, 2000 + SETTLE_MS).kind).toBe("Waiting");
    expect(watch.see(pull, 3000 + SETTLE_MS).kind).toBe("Waiting");
    expect(watch.see(other, 3000 + 2 * SETTLE_MS).kind).toBe("Waiting");
    expect(watch.see(other, 3000 + 3 * SETTLE_MS).kind).toBe("Failing");
    // Failures K3s does not retry pass through at once.
    const crash = state(rolling(), sets(), [troubled("new", [waitingOn("zulip", "CrashLoopBackOff", 4)])], []);
    expect(new Watch().see(crash, 0).kind).toBe("Failing");
  });
});

describe("kubectl lists", () => {
  test("a list or a slice kubectl prints with null items reads as empty", () => {
    for (const item of [readPod, replicaSetSchema, endpointSliceSchema]) {
      expect(read({ kind: "List", items: null, metadata: {} }, listSchema(item)).items).toEqual([]);
      expect(read({}, listSchema(item)).items).toEqual([]);
    }
    expect(read({ items: [{ metadata: { name: "omz-chat-a" } }] }, listSchema(readPod)).items.map((one) => one.metadata.name))
      .toEqual(["omz-chat-a"]);
    expect(read({ endpoints: null, ports: null }, endpointSliceSchema).endpoints).toEqual([]);
    expect(read({}, endpointSliceSchema).endpoints).toEqual([]);
  });
});
