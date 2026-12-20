import { describe, expect, test } from "bun:test";

import { Config } from "../../core/index.ts";
import { k3sImagesDetail, percent, runnable, shortName } from "./driver.ts";
import { Bundled } from "./services.ts";
import type { Status, StepId } from "./state.ts";

function statuses(done: readonly StepId[]): (id: StepId) => Status {
  const list = [...done];
  return (id) => (list.includes(id) ? "done" : "pending");
}

const failed = (id: StepId): Status => (id === "images" ? "failed" : "pending");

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

  test("the domain step waits for bootstrap and a chosen domain", () => {
    const all: StepId[] = ["images", "database", "keycloak", "vaultwarden", "zulip", "identity", "passwords", "chat"];
    expect(runnable(statuses(all), undefined)).toEqual([]);
    expect(runnable(statuses(all), "work.example.com")).toEqual(["domain"]);
    expect(runnable(statuses(all.slice(0, 7)), "work.example.com").every((id) => id !== "domain")).toBe(true);
    expect(runnable(failed, undefined)).toEqual([]);
  });

  test("progress numbers", () => {
    expect(percent(0, 0)).toBe(0);
    expect(percent(50, 200)).toBe(25);
    expect(percent(300, 200)).toBe(100);
    expect(shortName("docker.io/zulip/docker-zulip:11.6-0")).toBe("docker-zulip");
    expect(shortName("redis")).toBe("redis");
  });
});
