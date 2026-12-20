// Tests use stand-ins when an imported module is unavailable.
// Each stand-in loads only when its real module cannot load. Tests use the real module as soon as it loads.
// Bun resolves static imports before tests run, so preload this file first:
// `bun test --preload ./src/modules/erp/test-support.ts src/modules/erp`.
// Tests that need these stand-ins also import this file. Later imports have no effect.
// The stand-ins keep the real modules' names and shapes, but implement only what ERP tests need.

import { mock } from "bun:test";

import type { AppState, Config } from "../../core/index.ts";

/** `String::from_utf8_lossy`, as the runtime's `lossy`. */
function lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** Whether the module at `path` cannot be loaded: it is not there, or something it imports is not. */
async function missing(path: string): Promise<boolean> {
  try {
    await import(path);
    return false;
  } catch {
    return true;
  }
}

// `../../lib/runtime/index.ts` (omz-runtime): the names the ERP uses.
if (await missing("../../lib/runtime/index.ts")) {
  void mock.module("../../lib/runtime/index.ts", () => {
    const Health = { Missing: "Missing", Stopped: "Stopped", Starting: "Starting", Ready: "Ready" } as const;
    const Policy = { IfStopped: "IfStopped", IfChanged: "IfChanged", Always: "Always" } as const;
    const Applied = { Kept: "Kept", Created: "Created" } as const;
    const ImageState = { Present: "Present", Pulled: "Pulled", ByCluster: "ByCluster" } as const;
    class Output {
      code: number | undefined;
      stdout: Uint8Array;
      stderr: Uint8Array;
      constructor(fields: { code: number | undefined; stdout: Uint8Array; stderr: Uint8Array }) {
        this.code = fields.code;
        this.stdout = fields.stdout;
        this.stderr = fields.stderr;
      }
      success(): boolean {
        return this.code === 0;
      }
      text(): string {
        return lossy(this.stdout).trim();
      }
    }
    type Variant = { kind: "Spawn"; command: string; source: unknown };
    class RuntimeError extends Error {
      readonly variant: Variant;
      constructor(variant: Variant) {
        super(`cannot run \`${variant.command}\``);
        this.name = "RuntimeError";
        this.variant = variant;
      }
      get kind(): Variant["kind"] {
        return this.variant.kind;
      }
      chain(): string {
        return this.message;
      }
    }
    class Container {
      name: string;
      image: string;
      args: string[] = [];
      env: [string, string][] = [];
      secretEnv: [string, unknown][] = [];
      mounts: { volume: string; path: string }[] = [];
      readiness: unknown = undefined;
      memoryMib: number | undefined = undefined;
      hostPorts: { port: number; protocol: "tcp" | "udp" }[] = [];
      constructor(name: string, image: string) {
        this.name = name;
        this.image = image;
      }
      static new(name: string, image: string): Container {
        return new Container(name, image);
      }
    }
    const Probe = {
      Http(fields: { port: number; path: string }) {
        return { kind: "Http", port: fields.port, path: fields.path };
      },
      Tcp(fields: { port: number }) {
        return { kind: "Tcp", port: fields.port };
      },
    } as const;
    const refuse = (): Promise<never> =>
      Promise.reject(new RuntimeError({ kind: "Spawn", command: "k3s", source: new Error("no runtime in tests") }));
    const Runtime = {
      fromConfig(config: Config) {
        return {
          namespace: config.runtime.namespaceOrDefault(),
          ensure: refuse,
          stop: refuse,
          remove: refuse,
          health: refuse,
          exec: refuse,
          logs: () => Promise.resolve("no runtime in tests"),
          ensureImage: refuse,
          endpoints: refuse,
          rollout: refuse,
        };
      },
    } as const;
    const images = {
      REDIS: "docker.io/library/redis:8.12.2-alpine",
      ERP: "ghcr.io/couplet-physical-ai/omz-erp:16.63.0-3",
      ERP_MARIADB: "docker.io/library/mariadb:11.8.10",
    };
    return { Applied, Container, Health, ImageState, Output, Policy, Probe, Runtime, RuntimeError, images, lossy };
  });
}

// `../identity/index.ts`: the module catalogue and Keycloak.
if (await missing("../identity/index.ts")) {
  void mock.module("../identity/index.ts", () => {
    const Keycloak = { new: (): Promise<never> => Promise.reject(new Error("no Keycloak in tests")) };
    return {
      PUBLIC_URL_SETTING: "access.public_url",
      Keycloak,
      announce: (): void => undefined,
      registerModule: (): Promise<void> => Promise.resolve(),
    };
  });
}

// `../notify/index.ts`: notifications to people.
if (await missing("../notify/index.ts")) {
  void mock.module("../notify/index.ts", () => ({
    Kind: { Module: "module" },
    Notification: {
      new: (kind: string, title: string, body: string, url: string) => ({
        kind,
        title,
        subtitle: null,
        body,
        url,
        actor: null,
        thread: null,
        category: null,
        chat: null,
        data: null,
      }),
    },
    nameOf: (_state: AppState, _person: string): Promise<string> => Promise.resolve("Someone"),
    personByEmail: (_state: AppState, _email: string): Promise<string | undefined> => Promise.resolve(undefined),
    send: (): Promise<undefined> => Promise.resolve(undefined),
  }));
}

// `../services/index.ts`: the engine registry and the address pods reach the server at.
if (await missing("../services/index.ts")) {
  void mock.module("../services/index.ts", () => {
    interface Engine {
      id(): string;
      ownBackup?(): unknown;
    }
    const registered: Engine[] = [];
    const engines = {
      register(engine: Engine): void {
        const id = engine.id();
        for (let i = registered.length - 1; i >= 0; i -= 1) {
          if (registered[i]?.id() === id) registered.splice(i, 1);
        }
        registered.push(engine);
      },
      find(id: string): Engine | null {
        return registered.find((engine) => engine.id() === id) ?? null;
      },
      engineOwnBackup(engine: Engine): unknown {
        return engine.ownBackup?.() ?? null;
      },
    };
    return { engines, podUrl: (_config: Config): string | null => null };
  });
}

// `../setup/index.ts`: the running setup, service hosts and their endpoints.
if (await missing("../setup/index.ts")) {
  void mock.module("../setup/index.ts", () => {
    const hostnames = {
      list: (): Promise<unknown[]> => Promise.resolve([]),
      register: (): Promise<never> => Promise.reject(new Error("no setup in tests")),
      unregister: (): Promise<void> => Promise.resolve(),
    };
    const endpoints = {
      serveOnHost: (): Promise<never> => Promise.reject(new Error("no setup in tests")),
    };
    // `Setup` is a type to the ERP, so no value stands in for it.
    return { endpoints, hostnames };
  });
}
