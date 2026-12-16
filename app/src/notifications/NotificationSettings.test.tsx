// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Me, SessionProvider } from "../shell/session";
import { type Call, fakeApi, fieldError, invalid, type Reply, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../ui/form/testing";
import { NotificationSettings } from "./NotificationSettings";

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
