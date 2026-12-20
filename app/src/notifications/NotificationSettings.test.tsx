// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { button, type Call, click, fakeApi, fieldError, invalid, type Reply, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { NotificationSettings } from "./NotificationSettings";
import { DEVICE_KEY, type PushStatus } from "./push";

/** This iPhone's push registration as the settings page sees it; a test registers the device by `pushStatus.set`. */
const pushStatus = vi.hoisted(() => {
  let status: PushStatus = { state: null, device: null, error: null };
  const listeners = new Set<() => void>();
  return {
    get: () => status,
    set(next: PushStatus) {
      status = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
});
vi.mock("./runtime", async (original) => ({
  ...(await original<typeof import("./runtime")>()),
  usePushStatus: () => useSyncExternalStore(pushStatus.subscribe, pushStatus.get),
}));

const ADMIN: Me = { id: "me", email: "admin@example.org", name: "Admin", roles: ["admin"], permissions: [], photo_url: null };
const PREFERENCES = {
  chat_direct: true,
  chat_mention: true,
  chat_followed: true,
  connections: true,
  docs: true,
  passwords: true,
  access: true,
  modules: true,
  quiet_hours: { start: "22:00", end: "07:00", tz: "Europe/Berlin" },
};
const APNS = { team_id: "", key_id: "", bundle_id: "", environment: "production", configured: false };
const KEY = "-----BEGIN PRIVATE KEY-----\nMIGTapnsS3cret\n-----END PRIVATE KEY-----";

const page = () => (
  <SessionProvider me={ADMIN} onSignOut={() => Promise.resolve()}>
    <NotificationSettings />
  </SessionProvider>
);

const field = (name: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);

function server(extra: (call: Call) => Reply | undefined = () => undefined) {
  return fakeApi((call) => {
    if (call.path === "/api/modules") return { status: 200, body: { items: [{ id: "notify", name: "Notifications", enabled: true }] } };
    if (call.method === "GET" && call.path === "/api/v1/notify/preferences") return { status: 200, body: PREFERENCES };
    if (call.method === "GET" && call.path === "/api/v1/notify/apns") return { status: 200, body: APNS };
    return extra(call);
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Your phones", () => {
  const DEVICES = [
    { id: "d-lost", platform: "ios", bundle_id: "org.example.app", environment: "production", name: "Old iPhone", created_at: "2026-10-01T10:00:00Z" },
    { id: "d-here", platform: "ios", bundle_id: "org.example.app", environment: "production", name: null, created_at: "2026-12-01T10:00:00Z" },
  ];

  it("lists my phones and removes a lost one after asking, but not this one", async () => {
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ id: "d-here", token: "00ff" }));
    let devices = [...DEVICES];
    const calls = server(({ method, path }) => {
      if (method === "GET" && path === "/api/v1/notify/devices") return { status: 200, body: { items: devices, next_cursor: null } };
      if (method === "DELETE" && path === "/api/v1/notify/devices/d-lost") {
        devices = devices.filter((device) => device.id !== "d-lost");
        return { status: 204 };
      }
      return undefined;
    });
    const host = await render(page());
    await settle();
    expect(host.textContent).toContain("Old iPhone");
    expect(host.textContent).toContain("This device");
    // The web page has no push switch, so it does not point to one.
    expect(host.textContent).toContain("Remove a phone you lost or no longer use.");
    expect(host.textContent).not.toContain("switch above");
    expect(host.querySelector('[aria-label="Remove iPhone"]')).toBeNull();
    await click(host.querySelector('[aria-label="Remove Old iPhone"]'));
    const dialog = host.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    await submit(button(dialog, "Remove"));
    await settle();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/v1/notify/devices/d-lost"]);
    expect(host.textContent).not.toContain("Old iPhone");
    localStorage.removeItem(DEVICE_KEY);
  });

  it("shows this iPhone as soon as it registers for push", async () => {
    let devices: typeof DEVICES = [];
    server(({ method, path }) => (method === "GET" && path === "/api/v1/notify/devices" ? { status: 200, body: { items: devices, next_cursor: null } } : undefined));
    const host = await render(page());
    await settle();
    expect(host.textContent).toContain("No phone gets your push notifications.");
    devices = DEVICES.slice(1);
    await act(async () => pushStatus.set({ state: null, device: { id: "d-here", token: "00ff" }, error: null }));
    await settle();
    expect(host.textContent).not.toContain("No phone gets your push notifications.");
    expect(host.textContent).toContain("iPhone");
    pushStatus.set({ state: null, device: null, error: null });
  });

  it("says when no phone gets pushes", async () => {
    server(({ method, path }) => (method === "GET" && path === "/api/v1/notify/devices" ? { status: 200, body: { items: [], next_cursor: null } } : undefined));
    const host = await render(page());
    await settle();
    expect(host.textContent).toContain("No phone gets your push notifications.");
  });
});

describe("Quiet hours", () => {
  it("keeps the times when the server refuses them and shows why on the time zone", async () => {
    const calls = server(({ method, path }) =>
      method === "PUT" && path === "/api/v1/notify/preferences" ? invalid("invalid_quiet_hours", "this time zone is not known", { "quiet_hours.tz": "this time zone is not known" }) : undefined,
    );
    const host = await render(page());
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    await type(field("start"), "23:30");
    await submit(field("start"));
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { ...PREFERENCES, quiet_hours: { start: "23:30", end: "07:00", tz: "Europe/Berlin" } },
    ]);
    expect(fieldError(field("tz"))).toBe("This time zone is not known.");
    expect(fieldError(field("start"))).toBeNull();
    expect(field("start")?.value).toBe("23:30");
    expect(storedDrafts()).toContain("23:30");
  });

  it("shows a refused start time on From", async () => {
    server(({ method, path }) =>
      method === "PUT" && path === "/api/v1/notify/preferences" ? invalid("invalid_quiet_hours", "use HH:MM", { "quiet_hours.start": "use HH:MM" }) : undefined,
    );
    await render(page());
    await settle();
    await type(field("start"), "23:30");
    await submit(field("start"));
    expect(fieldError(field("start"))).toBe("Use HH:MM.");
    expect(fieldError(field("tz"))).toBeNull();
  });

  it("checks the time zone before it sends anything", async () => {
    const calls = server();
    await render(page());
    await settle();
    await type(field("tz"), "Mars/Base");
    await submit(field("tz"));
    expect(fieldError(field("tz"))).toBe("Enter a time zone such as Europe/Berlin.");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

describe("Apple push setup", () => {
  it("keeps the ids when the server refuses the key, shows why on the key, and never stores the key", async () => {
    server(({ method, path }) => (method === "PUT" && path === "/api/v1/notify/apns" ? invalid("invalid_apns_key", "the key is not an Apple push .p8 key", { key_p8: "the key is not an Apple push .p8 key" }) : undefined));
    const host = await render(page());
    await settle();
    expect(unmarkedFields(host)).toEqual([]);
    expect(document.querySelector('button[aria-label="Choose .p8 file for the APNs key"]')).not.toBeNull();
    await type(field("teamId"), "ABCDE12345");
    await type(field("keyId"), "KEY1234567");
    await type(field("bundleId"), "org.example.app");
    await type(field("keyP8"), KEY);
    await submit(field("teamId"));
    expect(fieldError(field("keyP8"))).toBe("The key is not an Apple push .p8 key.");
    expect(fieldError(field("teamId"))).toBeNull();
    expect(field("teamId")?.value).toBe("ABCDE12345");
    expect(field("keyP8")?.value).toBe(KEY);
    expect(storedDrafts()).toContain("ABCDE12345");
    expect(storedDrafts()).not.toContain("MIGTapnsS3cret");
  });

  it("asks for the ids and a key on first setup before it sends anything", async () => {
    const calls = server();
    await render(page());
    await settle();
    await submit(field("teamId"));
    expect(fieldError(field("teamId"))).toBe("Team ID is required.");
    expect(fieldError(field("keyP8"))).toBe("APNs key (.p8) is required.");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("puts a missing key id on Key ID, not on Team ID", async () => {
    server(({ method, path }) => (method === "PUT" && path === "/api/v1/notify/apns" ? invalid("invalid_apns_setup", "a key id is required", { key_id: "a key id is required" }) : undefined));
    await render(page());
    await settle();
    await type(field("teamId"), "ABCDE12345");
    await type(field("keyId"), "KEY1234567");
    await type(field("bundleId"), "org.example.app");
    await type(field("keyP8"), KEY);
    await submit(field("teamId"));
    expect(fieldError(field("keyId"))).toBe("A key id is required.");
    expect(fieldError(field("teamId"))).toBeNull();
  });
});
