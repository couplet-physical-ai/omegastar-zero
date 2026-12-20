// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";

import type { PendingAction, PushState } from "../mobile/native";
import { createMockNotify } from "./mock";
import { DEVICE_KEY, type PushBridge, PushRuntime, storedDevice } from "./push";

const granted: PushState = { permission: "granted", token: "abc123", environment: "sandbox", bundleId: "org.example.app", deviceName: "Test iPhone" };

class FakeBridge implements PushBridge {
  state: PushState = { ...granted, permission: "prompt", token: null };
  answer: PushState = granted;
  pending: PendingAction[] = [];
  opened: string[] = [];
  badges: number[] = [];
  completed: string[] = [];
  resets = 0;
  handlers: Record<string, ((value?: unknown) => void)[]> = {};
  listening = 0;

  private on(event: string, handler: (value?: unknown) => void): Promise<() => void> {
    (this.handlers[event] ??= []).push(handler);
    this.listening += 1;
    return Promise.resolve(() => {
      this.listening -= 1;
      this.handlers[event] = (this.handlers[event] ?? []).filter((entry) => entry !== handler);
    });
  }

  fire(event: string, value?: unknown): void {
    for (const handler of this.handlers[event] ?? []) handler(value);
  }

  pushState = async () => this.state;
  pushRegister = async () => {
    this.state = this.answer;
    return this.answer;
  };
  pushReset = async () => {
    this.resets += 1;
  };
  setBadge = async (count: number) => {
    this.badges.push(count);
  };
  takePending = async () => this.pending.splice(0);
  complete = async (id: string) => {
    this.completed.push(id);
  };
  takeOpened = async () => this.opened.splice(0);
  onAction = (handler: () => void) => this.on("action", handler);
  onReceived = (handler: (payload: string | null) => void) => this.on("received", () => handler(null));
  onToken = (handler: (state: PushState) => void) => this.on("token", (value) => handler(value as PushState));
  onOpened = (handler: () => void) => this.on("opened", handler);
}

function setup() {
  const bridge = new FakeBridge();
  const client = createMockNotify();
  const log: string[] = [];
  let refreshed = 0;
  const runtime = new PushRuntime({
    bridge,
    client,
    actions: {
      markRead: async (ids) => log.push(`read ${ids.join(",")}`),
      sendChat: async (_target, content) => log.push(`send ${content}`),
      decide: async (id, decision) => log.push(`${decision} ${id}`),
      navigate: (path) => log.push(`go ${path}`),
    },
    refresh: () => {
      refreshed += 1;
    },
  });
  return { bridge, client, log, runtime, refreshed: () => refreshed };
}

const reply = (id: string, text: string): PendingAction => ({
  id,
  action: "reply",
  text,
  payload: JSON.stringify({ omz: { id: `n-${id}`, chat: { type: "stream", stream_id: 1, topic: "t" } } }),
});

beforeEach(() => localStorage.clear());

describe("PushRuntime", () => {
  it("waits for the person before asking iOS for permission", async () => {
    const { bridge, client, runtime } = setup();
    await runtime.start();
    expect(runtime.getStatus().state?.permission).toBe("prompt");
    expect(client.deviceList).toEqual([]);
    expect(storedDevice()).toBeNull();
    expect(bridge.listening).toBe(4);
  });

  it("registers the device once permission is given and remembers it", async () => {
    const { client, runtime } = setup();
    await runtime.start();
    const state = await runtime.enable();
    expect(state?.token).toBe("abc123");
    expect(client.deviceList).toEqual([
      { id: "dev-1", platform: "ios", token: "abc123", bundle_id: "org.example.app", environment: "sandbox", name: "Test iPhone" },
    ]);
    expect(storedDevice()).toEqual({ id: "dev-1", token: "abc123" });
    expect(runtime.getStatus()).toMatchObject({ device: { id: "dev-1" }, error: null });
  });

  it("registers again on start when permission was given before, and on a new token", async () => {
    const { bridge, client, runtime } = setup();
    bridge.state = granted;
    await runtime.start();
    expect(client.deviceList.map((device) => device.token)).toEqual(["abc123"]);
    bridge.fire("token", { ...granted, token: "def456" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.deviceList.map((device) => device.token)).toEqual(["abc123", "def456"]);
    expect(storedDevice()?.token).toBe("def456");
  });

  it("shows a refusal and a failure", async () => {
    const { bridge, client, runtime } = setup();
    bridge.answer = { ...granted, permission: "denied", token: null };
    await runtime.enable();
    expect(runtime.getStatus().state?.permission).toBe("denied");
    expect(client.deviceList).toEqual([]);
    bridge.pushRegister = async () => {
      throw { message: "no valid aps-environment", code: "registration_failed" };
    };
    expect(await runtime.enable()).toBeNull();
    expect(runtime.getStatus().error).toBe("no valid aps-environment");
    client.registerDevice = async () => {
      throw new Error("server down");
    };
    await runtime.register(granted);
    expect(runtime.getStatus().error).toBe("server down");
  });

  it("handles waiting actions in order and tells iOS each is done", async () => {
    const { bridge, log, runtime } = setup();
    bridge.pending = [reply("1", "first"), { id: "2", action: "open", text: null, payload: JSON.stringify({ omz: { id: "n-2", url: "/people" } }) }];
    await runtime.start();
    expect(log).toEqual(["send first", "read n-1", "go /people", "read n-2"]);
    expect(bridge.completed).toEqual(["1", "2"]);
    bridge.pending = [reply("3", "later")];
    bridge.fire("action");
    await runtime.drain();
    expect(log.slice(4)).toEqual(["send later", "read n-3"]);
    expect(bridge.completed).toEqual(["1", "2", "3"]);
  });

  it("reloads the inbox after actions taken while the app was away, and not when there were none", async () => {
    const { bridge, runtime, refreshed } = setup();
    await runtime.start();
    expect(refreshed()).toBe(0);
    bridge.pending = [reply("4", "from the lock screen")];
    bridge.fire("action");
    await runtime.drain();
    expect(refreshed()).toBe(1);
  });

  it("follows the newest app link and reloads the inbox when a notification arrives", async () => {
    const { bridge, log, runtime, refreshed } = setup();
    bridge.opened = ["/people", "/chat/dm/7"];
    await runtime.start();
    expect(log).toEqual(["go /chat/dm/7"]);
    bridge.opened = ["/docs"];
    bridge.fire("opened");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual(["go /chat/dm/7", "go /docs"]);
    bridge.fire("received");
    expect(refreshed()).toBe(1);
  });

  it("sets the badge", async () => {
    const { bridge, runtime } = setup();
    runtime.setBadge(3);
    await Promise.resolve();
    expect(bridge.badges).toEqual([3]);
  });

  it("unregisters on sign-out and stops listening", async () => {
    const { bridge, client, runtime } = setup();
    bridge.state = granted;
    await runtime.start();
    expect(client.deviceList).toHaveLength(1);
    await runtime.signOut();
    expect(client.deviceList).toEqual([]);
    expect(storedDevice()).toBeNull();
    expect(bridge.resets).toBe(1);
    expect(bridge.listening).toBe(0);
    expect(runtime.getStatus()).toMatchObject({ device: null, state: null });
  });

  it("drops the listeners of a start that a stop overtook", async () => {
    const { bridge, runtime } = setup();
    const first = runtime.start();
    runtime.stop();
    const second = runtime.start();
    await Promise.all([first, second]);
    expect(bridge.listening).toBe(4);
    runtime.stop();
    expect(bridge.listening).toBe(0);
  });

  it("reads only a well-formed stored device", () => {
    localStorage.setItem(DEVICE_KEY, "{");
    expect(storedDevice()).toBeNull();
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ id: 1, token: "x" }));
    expect(storedDevice()).toBeNull();
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ id: "d", token: "x" }));
    expect(storedDevice()).toEqual({ id: "d", token: "x" });
  });

  it("tells subscribers about status changes", async () => {
    const { runtime } = setup();
    let calls = 0;
    const leave = runtime.subscribe(() => {
      calls += 1;
    });
    await runtime.enable();
    expect(calls).toBeGreaterThan(0);
    leave();
  });
});
