import { describe, expect, test } from "bun:test";

import type { Membership } from "./actor.ts";
import { setupAuthenticator } from "./auth.ts";
import { Config } from "./config.ts";
import { OmzError } from "./error.ts";
import { uuidFromU128, uuidSimple } from "./ids.ts";
import { AppState } from "./state.ts";
import { spec } from "./testing.ts";
import { VERSION } from "./version.ts";

function state(): AppState {
  const config = Config.default();
  config.domain = "work.example.com";
  return new AppState(config, [spec("people", true), spec("docs", false)], setupAuthenticator);
}

function caught(run: () => unknown): OmzError | undefined {
  try {
    run();
  } catch (error) {
    return error as OmzError;
  }
  return undefined;
}

function lookup(_state: AppState, id: string): Promise<Membership> {
  return Promise.resolve({ email: `${uuidSimple(id)}@example.com`, groups: ["/teams/ops"] });
}

describe("state", () => {
  test("a weak handle finds the state while it lives", () => {
    const s = state();
    const weak = s.downgrade();
    const found = weak.upgrade();
    expect(found).toBe(s);
    const KEY = Symbol("u8");
    expect(found?.extension(KEY, () => 7)).toBe(s.extension(KEY, () => 8));
  });

  test("starts in setup mode without a database", () => {
    const s = state();
    expect(s.mode()).toBe("setup");
    expect(caught(() => s.db())?.kind).toBe("not_ready");
    expect(s.config().domain).toBe("work.example.com");
    s.setMode("ready");
    expect(s.mode()).toBe("ready");
    s.setMode("setup");
    expect(s.mode()).toBe("setup");
  });

  test("an extension is made once per key and shared", () => {
    const s = state();
    const HUB = Symbol("hub");
    const COUNT = Symbol("count");
    const first = s.extension(HUB, () => ({ name: "hub" }));
    const again = s.extension(HUB, () => ({ name: "other" }));
    expect(again).toBe(first);
    expect(again.name).toBe("hub");
    expect(s.extension(COUNT, () => 7)).toBe(7);
    expect(s.extension(COUNT, () => 8)).toBe(7);
    expect(s.extensionCount()).toBe(2);
    const fresh = new AppState(Config.default(), [], setupAuthenticator);
    expect(fresh.extension(COUNT, () => 9)).toBe(9);
  });

  test("membership comes from the installed lookup once", async () => {
    const s = state();
    const person = uuidFromU128(7n);
    expect(await s.membership(person)).toEqual({ email: "", groups: [] });
    s.setMembership(lookup);
    const found = await s.membership(person);
    expect(found.email).toBe(`${uuidSimple(person)}@example.com`);
    expect(found.groups).toEqual(["/teams/ops"]);
    const again = caught(() => s.setMembership(lookup));
    expect(again?.kind).toBe("conflict");
    expect(again?.code).toBe("membership_already_set");
  });

  test("modules start in their default state", () => {
    const s = state();
    expect(s.modules().map((m) => m.spec.id)).toEqual(["people", "docs"]);
    expect(s.module("people")?.state()).toBe("enabled");
    expect(s.module("docs")?.state()).toBe("disabled");
    expect(s.module("chat")).toBeUndefined();
  });

  test("outgoing requests name the product", async () => {
    let agent = null as string | null;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        agent = request.headers.get("user-agent");
        return new Response(null, { status: 204 });
      },
    });
    try {
      const response = await state().http().fetch(`http://127.0.0.1:${server.port}/`);
      expect(response.status).toBe(204);
      expect(agent).toBe(`omegastar-zero/${VERSION}`);
    } finally {
      server.stop(true);
    }
  });
});
