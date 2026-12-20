// @vitest-environment happy-dom
import { act, StrictMode, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { RouterProvider, useRouter } from "../../shell/router";
import { type Me, SessionProvider, useSession } from "../../shell/session";
import { render, unmount } from "../../ui/form/testing";
import ChatPage from "./index";
import { endChatSession } from "./lifetime";
import { KEEP_MS } from "./store";

const ADA: Me = { id: "p-ada", email: "ada@example.com", name: "Ada", roles: [], permissions: [], photo_url: null };
const GRACE: Me = { ...ADA, id: "p-grace", email: "grace@example.com", name: "Grace" };

const encoder = new TextEncoder();
const reply = (status: number, body: unknown) =>
  Promise.resolve({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

let calls: string[] = [];
let queues = 0;
/** Each open events poll; calling one answers it with BAD_EVENT_QUEUE_ID. */
let polls: (() => void)[] = [];
/** Registrations wait here when held. */
let held: (() => void)[] | null = null;

function registered() {
  queues += 1;
  return {
    result: "success",
    queue_id: `q${queues}`,
    last_event_id: -1,
    user_id: 1,
    full_name: "Ada",
    realm_users: [{ user_id: 1, full_name: "Ada", email: "ada@example.com", avatar_url: null, is_active: true }],
    subscriptions: [
      { stream_id: 5, name: "general", color: "#000", invite_only: false, is_muted: false, description: "" },
      { stream_id: 6, name: "sandbox", color: "#000", invite_only: false, is_muted: false, description: "" },
    ],
    unread_msgs: { streams: [], pms: [], huddles: [], mentions: [] },
    presences: {},
    user_status: {},
    server_timestamp: 1,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  queues = 0;
  polls = [];
  held = null;
  window.history.replaceState(null, "", "/chat");
  useTransport({
    ...webTransport,
    request: (method, path) => {
      calls.push(`${method} ${path}`);
      const bare = path.split("?")[0];
      if (bare === "/api/modules") return reply(200, { items: [] });
      if (bare === "/api/v1/chat/register") {
        if (held) {
          const wait = held;
          return new Promise((resolve) => wait.push(() => resolve(reply(200, registered()))));
        }
        return reply(200, registered());
      }
      if (bare === "/api/v1/chat/events" && method === "GET") {
        return new Promise((resolve) =>
          polls.push(() => resolve(reply(400, { result: "error", msg: "Bad event queue ID", code: "BAD_EVENT_QUEUE_ID" }))),
        );
      }
      if (bare === "/api/v1/chat/messages") return reply(200, { result: "success", messages: [], found_oldest: true, found_newest: true });
      return reply(200, { result: "success" });
    },
  });
});

afterEach(async () => {
  await unmount();
  await endChatSession(ADA.id);
  await endChatSession(GRACE.id);
  vi.useRealTimers();
});

const flush = () => act(() => vi.advanceTimersByTimeAsync(10));

async function go(path: string) {
  await act(async () => {
    window.history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await flush();
}

function Pages() {
  const { path } = useRouter();
  return path.startsWith("/chat") ? <ChatPage /> : <p>Tasks</p>;
}

function SignOut() {
  const { signOut } = useSession();
  return (
    <button type="button" onClick={() => void signOut()}>
      Sign out
    </button>
  );
}

let switchTo: (me: Me) => void = () => undefined;

function Signed() {
  const [me, setMe] = useState(ADA);
  useEffect(() => {
    switchTo = setMe;
  }, []);
  return (
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <SignOut />
      <Pages />
    </SessionProvider>
  );
}

async function open() {
  await render(
    <StrictMode>
      <RouterProvider>
        <Signed />
      </RouterProvider>
    </StrictMode>,
  );
  await flush();
}

const count = (prefix: string) => calls.filter((c) => c.startsWith(prefix)).length;
const REGISTER = "POST /api/v1/chat/register";
const NEWEST = "GET /api/v1/chat/messages?anchor=newest";
const DELETE = "DELETE /api/v1/chat/events";

describe("the chat session outlives the Chat page", () => {
  it("registers once for Chat, elsewhere and Chat again, and asks for the newest page once per opening", async () => {
    await open();
    expect(document.body.textContent).toContain("general");
    expect([count(REGISTER), count(NEWEST), count(DELETE)]).toEqual([1, 1, 0]);
    await go("/tasks");
    expect(document.body.textContent).toContain("Tasks");
    await act(() => vi.advanceTimersByTimeAsync(KEEP_MS - 1000));
    await go("/chat");
    expect(document.body.textContent).toContain("general");
    expect([count(REGISTER), count(NEWEST), count(DELETE)]).toEqual([1, 2, 0]);
    // The returning page found the state at once: no "Connecting" screen in between.
    expect(document.body.textContent).not.toContain("Connecting to chat");
  });

  it("a return to Chat opens the conversation the person left, and a later /chat stays the list", async () => {
    await open();
    await go("/chat/channel/6/topic/plans");
    await go("/tasks");
    await go("/chat");
    expect(window.location.pathname).toBe("/chat/channel/6/topic/plans");
    // Within the page, /chat (a phone's way back to the list) is not sent anywhere.
    await go("/chat");
    expect(window.location.pathname).toBe("/chat");
    await go("/tasks");
    await go("/chat");
    expect(window.location.pathname).toBe("/chat");
  });

  it("another person signing in does not open the conversation the previous one left", async () => {
    await open();
    await go("/chat/channel/6");
    await go("/tasks");
    await act(async () => switchTo(GRACE));
    await flush();
    await go("/chat");
    expect(window.location.pathname).toBe("/chat");
  });

  it("deletes the queue once the page has been closed for the whole window, and registers again after", async () => {
    await open();
    await go("/tasks");
    await act(() => vi.advanceTimersByTimeAsync(KEEP_MS - 20));
    expect(count(DELETE)).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(calls.filter((c) => c.startsWith(DELETE))).toEqual(["DELETE /api/v1/chat/events?queue_id=q1"]);
    await go("/chat");
    expect([count(REGISTER), count(NEWEST)]).toEqual([2, 2]);
  });

  it("ends at once on sign-out", async () => {
    await open();
    await act(async () => (document.querySelector("button") as HTMLButtonElement).click());
    expect(calls.filter((c) => c.startsWith(DELETE))).toEqual(["DELETE /api/v1/chat/events?queue_id=q1"]);
  });

  it("ends when the app leaves the session another way, such as an expired session sending it back to sign-in", async () => {
    await open();
    expect(count(DELETE)).toBe(0);
    await unmount();
    await flush();
    expect(calls.filter((c) => c.startsWith(DELETE))).toEqual(["DELETE /api/v1/chat/events?queue_id=q1"]);
  });

  it("ends at once when another person signs in, even while away from Chat, and starts theirs", async () => {
    await open();
    await go("/tasks");
    await act(async () => switchTo(GRACE));
    await flush();
    expect(calls.filter((c) => c.startsWith(DELETE))).toEqual(["DELETE /api/v1/chat/events?queue_id=q1"]);
    await go("/chat");
    expect([count(REGISTER), count(NEWEST)]).toEqual([2, 2]);
  });

  it("re-registers a queue the server dropped and asks for the newest page again", async () => {
    await open();
    expect([count(REGISTER), count(NEWEST)]).toEqual([1, 1]);
    await act(async () => polls.at(-1)?.());
    await flush();
    expect([count(REGISTER), count(NEWEST)]).toEqual([2, 2]);
    expect(count(DELETE)).toBe(0);
  });

  it("asks once more after a registration that was under way when the page opened", async () => {
    await open();
    await go("/tasks");
    held = [];
    await act(async () => polls.at(-1)?.());
    await flush();
    expect(count(REGISTER)).toBe(2);
    await go("/chat");
    // Asked for before the new queue existed: events from before it may be missing, so it asks again once.
    expect(count(NEWEST)).toBe(2);
    const release = held;
    held = null;
    await act(async () => release.forEach((answer) => answer()));
    await flush();
    expect([count(REGISTER), count(NEWEST)]).toEqual([2, 3]);
  });
});
