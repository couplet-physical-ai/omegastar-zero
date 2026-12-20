import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Config, waitFor } from "../../core/index.ts";
import { fingerprint, type ImageState, images, SPEC_ANNOTATION } from "../../lib/runtime/index.ts";
import { Dsn } from "./database.ts";
import {
  type Background,
  healthWait,
  imagesOf,
  k3sImagesDetail,
  percent,
  PULL_CONCURRENCY,
  PULL_ORDER,
  pullImages,
  pullingDetail,
  run,
  runnable,
  shortName,
  startService,
  STEPS,
  type Work,
} from "./driver.ts";
import type { Setup } from "./machine.ts";
import { SetupError } from "./error.ts";
import { Bundled } from "./services.ts";
import { SetupState, type Status, type StepId } from "./state.ts";
import { fixture } from "./testing.ts";

const REVISION = "deployment.kubernetes.io/revision";
const TEMPLATE_HASH = "pod-template-hash";

/// A `k3s` stand-in in `dir`: the namespace exists, the Deployment `name` runs scaled up and ready with the spec
/// fingerprint `print`, and whatever is applied lands in `applied.json`.
function cluster(dir: string, name: string, print: string): string {
  const write = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
  write("deployment.json", {
    metadata: { name, generation: 2, annotations: { [SPEC_ANNOTATION]: print, [REVISION]: "2" }, labels: {} },
    spec: { replicas: 1 },
    status: { observedGeneration: 2, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
  });
  write("replicasets.json", {
    items: [{ metadata: { name: `${name}-r2`, annotations: { [REVISION]: "2" }, labels: { [TEMPLATE_HASH]: "r2" } } }],
  });
  write("pods.json", {
    items: [
      {
        metadata: { name: `${name}-r2-a`, annotations: {}, labels: { [TEMPLATE_HASH]: "r2" } },
        status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
      },
    ],
  });
  const program = join(dir, "k3s");
  const script = [
    "#!/bin/sh",
    'here=$(dirname "$0")',
    'case "$*" in',
    '  "kubectl apply "*) cat > "$here/applied.json" ;;',
    '  "kubectl get namespace "*) echo namespace/omz ;;',
    '  *" deployment "*) cat "$here/deployment.json" ;;',
    '  *" replicaset "*) cat "$here/replicasets.json" ;;',
    '  *" pod "*) cat "$here/pods.json" ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n");
  writeFileSync(program, script, { mode: 0o755 });
  return program;
}

/// The spec fingerprint of the Deployment in `applied.json`, or `undefined` when nothing was applied.
function appliedPrint(dir: string): string | undefined {
  const file = join(dir, "applied.json");
  if (!existsSync(file)) return undefined;
  const list = JSON.parse(readFileSync(file, "utf8")) as { items: { kind: string; metadata: { annotations?: Record<string, string> } }[] };
  return list.items.find((item) => item.kind === "Deployment")?.metadata.annotations?.[SPEC_ANNOTATION];
}

function statuses(done: readonly StepId[]): (id: StepId) => Status {
  const list = [...done];
  return (id) => (list.includes(id) ? "done" : "pending");
}

const failed = (id: StepId): Status => (id === "images" ? "failed" : "pending");

/// Keycloak and Vaultwarden are both done.
const servicesStarted = (now: SetupState) =>
  (["keycloak", "vaultwarden"] as const).every((id) => SetupState.status(now, id) === "done");

describe("driver", () => {
  test("step details name where the services are", () => {
    const config = Config.default();
    expect(Bundled.Keycloak.url(config)).toBe("http://127.0.0.1:8180/kc");
    expect(Bundled.Vaultwarden.url(config)).toBe("http://127.0.0.1:8280/vault");
    expect(Bundled.Zulip.url(config)).toBe("http://127.0.0.1:8380");
    config.keycloak.url = "http://10.43.0.6:8180/kc";
    config.vault.url = "http://10.43.0.7:8280/vault";
    config.zulip.url = "http://10.43.0.8";
    expect(Bundled.Keycloak.url(config)).toBe("http://10.43.0.6:8180/kc");
    expect(Bundled.Vaultwarden.url(config)).toBe("http://10.43.0.7:8280/vault");
    expect(Bundled.Zulip.url(config)).toBe("http://10.43.0.8");
    expect(k3sImagesDetail(6, 0)).toBe("6 images pulled on the K3s node");
    expect(k3sImagesDetail(0, 6)).toBe("6 images left for the K3s node to pull");
  });

  test("images pull before the database is known", () => {
    expect(runnable(statuses([]), undefined)).toEqual(["images"]);
    expect(runnable(statuses(["images"]), undefined)).toEqual([]);
    expect(runnable(statuses(["database"]), undefined)).toEqual(["images"]);
  });

  test("services start together then bootstrap follows each", () => {
    const base: StepId[] = ["images", "database"];
    expect(runnable(statuses(base), undefined)).toEqual(["keycloak", "vaultwarden", "zulip"]);
    const kc: StepId[] = [...base, "keycloak", "vaultwarden", "zulip"];
    expect(runnable(statuses(kc), undefined)).toEqual(["identity"]);
    const identity: StepId[] = [...kc, "identity"];
    expect(runnable(statuses(identity), undefined)).toEqual(["passwords", "chat"]);
    const onlyVault: StepId[] = [...base, "keycloak", "vaultwarden", "identity"];
    expect(runnable(statuses(onlyVault), undefined)).toEqual(["zulip", "passwords"]);
  });

  test("each service waits only for its own images", () => {
    expect(imagesOf(Bundled.Keycloak)).toEqual([images.KEYCLOAK]);
    expect(imagesOf(Bundled.Vaultwarden)).toEqual([images.VAULTWARDEN]);
    expect(imagesOf(Bundled.Zulip).toSorted()).toEqual([images.ZULIP, images.REDIS, images.MEMCACHED, images.RABBITMQ].toSorted());
    expect(PULL_ORDER.toSorted()).toEqual([...images.BUNDLED].toSorted());
    expect(PULL_ORDER.slice(0, PULL_CONCURRENCY).toSorted()).toEqual([images.KEYCLOAK, images.VAULTWARDEN, images.ZULIP].toSorted());

    const base = statuses(["database"]);
    expect(runnable(base, undefined, new Set())).toEqual(["images"]);
    expect(runnable(base, undefined, new Set([images.KEYCLOAK]))).toEqual(["images", "keycloak"]);
    const allButZulip = new Set(images.BUNDLED.filter((image) => image !== images.ZULIP));
    expect(runnable(base, undefined, allButZulip)).toEqual(["images", "keycloak", "vaultwarden"]);
    expect(runnable(base, undefined, new Set(images.BUNDLED))).toEqual(["images", "keycloak", "vaultwarden", "zulip"]);
    expect(runnable(statuses([]), undefined, new Set(images.BUNDLED))).toEqual(["images"]);
  });

  test("the images detail names each running download with its seconds", () => {
    const running = new Map([
      [images.KEYCLOAK, 1_000],
      [images.ZULIP, 1_000],
      [images.REDIS, 40_500],
    ]);
    expect(pullingDetail(running, 43_200)).toBe("pulling keycloak 42s, docker-zulip 42s, redis 2s");
    expect(pullingDetail(new Map([[images.KEYCLOAK, 5_000]]), 4_000)).toBe("pulling keycloak 0s");
  });

  // Keycloak's image lands long before Zulip's, the largest, so Keycloak starts while Zulip's still downloads.
  test("Keycloak starts before the Zulip image download ends", async () => {
    const fx = fixture(["database"]);
    const zulipImage = Promise.withResolvers<ImageState>();
    const events: string[] = [];
    const pulling = new Set<string>();
    let most = 0;
    const pull = async (image: string): Promise<ImageState> => {
      pulling.add(image);
      most = Math.max(most, pulling.size);
      const result = image === images.ZULIP ? await zulipImage.promise : await Bun.sleep(1).then(() => "Pulled" as const);
      pulling.delete(image);
      events.push(`pulled ${image}`);
      return result;
    };
    const stub = (id: Background): Work => async () => {
      events.push(`started ${id}`);
      return "done";
    };
    const steps: Record<Background, Work> = { ...STEPS };
    for (const id of Object.keys(steps) as Background[]) steps[id] = stub(id);
    steps.images = (setup: Setup) => pullImages(setup, pull);
    const state = (): SetupState => fx.setup.state();
    try {
      void run(fx.setup, steps);
      await waitFor(fx.setup.subscribe(), servicesStarted);
      expect(SetupState.status(state(), "images")).toBe("running");
      expect(SetupState.status(state(), "zulip")).toBe("pending");
      expect(events).toContain("started keycloak");
      expect(events).toContain("started vaultwarden");
      expect(events).not.toContain(`pulled ${images.ZULIP}`);
      expect(events).not.toContain("started zulip");

      zulipImage.resolve("Pulled");
      await waitFor(fx.setup.subscribe(), (now) => SetupState.status(now, "chat") === "done");
      expect(events.indexOf(`pulled ${images.ZULIP}`)).toBeLessThan(events.indexOf("started zulip"));
      expect(SetupState.step(state(), "images")?.detail).toBe(k3sImagesDetail(PULL_ORDER.length, 0));
      expect(most).toBe(PULL_CONCURRENCY);
    } finally {
      zulipImage.resolve("Pulled");
      await fx.cleanup();
    }
  });

  test("a failed download stops new ones and fails the images step", async () => {
    const fx = fixture(["database"]);
    const pulled: string[] = [];
    const pull = async (image: string): Promise<ImageState> => {
      if (image === images.KEYCLOAK) throw new Error("no route to quay.io");
      await Bun.sleep(5);
      pulled.push(image);
      return "Pulled";
    };
    try {
      expect(fx.setup.begin("images", "Pending")).toBe(true);
      let thrown: unknown;
      try {
        await pullImages(fx.setup, pull);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(SetupError);
      expect(pulled.toSorted()).toEqual([images.VAULTWARDEN, images.ZULIP].toSorted());
      expect([...fx.setup.presentImages()].toSorted()).toEqual(pulled.toSorted());
    } finally {
      await fx.cleanup();
    }
  });

  test("the domain step waits for bootstrap and a chosen domain", () => {
    const all: StepId[] = ["images", "database", "keycloak", "vaultwarden", "zulip", "identity", "passwords", "chat"];
    expect(runnable(statuses(all), undefined)).toEqual([]);
    expect(runnable(statuses(all), "work.example.com")).toEqual(["domain"]);
    expect(runnable(statuses(all.slice(0, 7)), "work.example.com").every((id) => id !== "domain")).toBe(true);
    expect(runnable(failed, undefined)).toEqual([]);
  });

  // A reinstall over a namespace that was not deleted finds the services of the earlier install still running,
  // with that install's secrets. Setup replaces them, and keeps one that already runs what it would apply.
  test("setup replaces a service left with other settings and keeps an identical one", async () => {
    const health = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const fx = fixture(["images", "database"]);
    try {
      fx.setup.setDsn(Dsn.parse("postgres://u:p@db.example.com/omz"));
      const config = fx.setup.app().config();
      config.runtime.keycloakHealthUrl = `http://127.0.0.1:${health.port}/kc/health/ready`;
      config.vault.url = `http://127.0.0.1:${health.port}/vault`;
      const dir = fx.dir.path();
      for (const service of [Bundled.Keycloak, Bundled.Vaultwarden]) {
        const name = service.target().service;
        const wanted = fingerprint(service.spec(fx.setup.serviceEnv(), config));

        config.runtime.k3s = cluster(dir, name, "an-earlier-install");
        await startService(fx.setup, service);
        expect([name, appliedPrint(dir)]).toEqual([name, wanted]);

        rmSync(join(dir, "applied.json"));
        config.runtime.k3s = cluster(dir, name, wanted);
        await startService(fx.setup, service);
        expect([name, appliedPrint(dir)]).toEqual([name, undefined]);
      }
    } finally {
      void health.stop(true);
      await fx.cleanup();
    }
  }, 30_000);

  test("progress numbers", () => {
    expect(percent(0, 0)).toBe(0);
    expect(percent(50, 200)).toBe(25);
    expect(percent(300, 200)).toBe(100);
    expect(shortName("docker.io/zulip/docker-zulip:11.6-0")).toBe("docker-zulip");
    expect(shortName("redis")).toBe("redis");
  });
});

describe("a service step's health wait", () => {
  test("reports what the rollout waits for on the step's progress", () => {
    const told: [string, number, string][] = [];
    const options = healthWait({ progress: (id, progress, detail) => told.push([id, progress, detail]) }, "zulip");
    options.progress?.("0 of 1 pods ready (zulip: ContainerCreating)");
    expect(told).toHaveLength(1);
    expect(told[0]?.slice(0, 2)).toEqual(["zulip", 50]);
    expect(told[0]?.[2]).toContain("0 of 1 pods ready (zulip: ContainerCreating)");
  });
});
