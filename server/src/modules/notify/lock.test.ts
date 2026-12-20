// Under the Google-only lock, the collab surfaces are closed at the front door to a caller without a session.
// Guest meeting links are closed too. Chat on the main host serves only people signed in here, so it is closed as well.
// Zulip's push bouncer listener checks Zulip's own key and stays outside the lock.

import { afterAll, describe, expect, mock, test } from "bun:test";

import { Actor, AppState, type Authenticator, Config } from "../../core/index.ts";

let enabled = true;
/// Once this file is done, the real lock answers again: the mocked module stays for the rest of the process.
let mocked = true;
const real = await import("../identity/lock.ts");
const realReadLock = real.readLock;
await mock.module("../identity/lock.ts", () => ({
  ...real,
  readLock: (state: AppState) => (mocked ? Promise.resolve({ enabled, domains: ["example.com"] }) : realReadLock(state)),
}));
const { router } = await import("../../server/router.ts");
const bouncer = await import("./bouncer.ts");

afterAll(() => {
  // Other files in this process read the real lock from here on.
  mocked = false;
  enabled = false;
});

const nobody: Authenticator = () => Promise.resolve(Actor.anonymous());
const FAR = { peer: { address: "203.0.113.9", port: 40000 } };

describe("collab surfaces under the Google-only lock", () => {
  test("a guest meeting link and Jitsi's log-in button send a browser to Google sign-in", async () => {
    enabled = true;
    const app = router(new AppState(Config.default(), [], nobody));
    for (const path of ["/meet/team-standup", "/api/v1/meet/auth?room=team-standup", "/chat/"]) {
      const response = await app.request(path, { headers: { accept: "text/html" } }, FAR);
      expect([path, response.status, response.headers.get("location")]).toEqual([
        path,
        303,
        `/api/auth/google/start?return=${encodeURIComponent(path)}`,
      ]);
    }
  });

  test("every collab API answers a caller without a session with a bare 401", async () => {
    enabled = true;
    const app = router(new AppState(Config.default(), [], nobody));
    const calls: [string, RequestInit][] = [
      ["/api/v1/meet/rooms/team-standup/join", { method: "POST" }],
      ["/api/v1/meet/status", {}],
      ["/api/v1/chat-messages", {}],
      ["/api/v1/notify/events", {}],
      ["/api/v1/notify/inbox", {}],
      ["/api/v1/mentions/search?q=a", {}],
      ["/api/v1/connections/crm/proxy/v1/items", {}],
      ["/api/v1/connections/oauth/callback?code=x&state=y", {}],
    ];
    for (const [path, init] of calls) {
      const response = await app.request(path, init, FAR);
      expect([path, response.status, await response.text()]).toEqual([path, 401, ""]);
    }
  });

  test("chat on the main host serves only people signed in here: a chat key without a session gets a bare 401", async () => {
    enabled = true;
    const app = router(new AppState(Config.default(), [], nobody));
    for (const path of ["/chat/json/users/me", "/chat/api/v1/messages", "/api/v1/chat/users/me"]) {
      const tries: Record<string, string>[] = [{ authorization: "Basic dXNlcjprZXk=" }, {}];
      for (const headers of tries) {
        const response = await app.request(path, { headers }, FAR);
        expect([path, response.status, await response.text()]).toEqual([path, 401, ""]);
      }
    }
  });

  test("Zulip's push bouncer listener is not behind the lock: it still checks Zulip's own key", async () => {
    enabled = true;
    const app = bouncer.router(new AppState(Config.default(), [], nobody));
    const response = await app.request("/api/v1/remotes/push/register", { method: "POST" }, FAR);
    expect(response.status).not.toBe(303);
    expect(await response.text()).not.toBe("");
  });
});
