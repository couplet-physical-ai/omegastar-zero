// @vitest-environment happy-dom
import { act, StrictMode, useEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { RouterProvider, useRouter } from "../../shell/router";
import { type Me, SessionProvider, useSession } from "../../shell/session";
import { ToastProvider } from "../../ui";
import { button, click, fakeApi, render, settle, unmount } from "../../ui/form/testing";
import { callState, leaveCall } from "./active";
import { ActiveCall } from "./call";
import MeetingsPage from "./index";
import { clipFor } from "./stage";

const ME: Me = { id: "me", email: "me@example.org", name: "Me", roles: ["member"], permissions: ["meet:write"], photo_url: null };
const LIN: Me = { ...ME, id: "lin", email: "lin@example.org", name: "Lin" };

const room = (id: string, slug: string, title: string) => ({
  id,
  slug,
  title,
  created_by: "me",
  guests_allowed: false,
  starts_at: null,
  ends_at: null,
  created_at: "2026-12-16T10:00:00Z",
  updated_at: "2026-12-16T10:00:00Z",
  link: null,
  participants: null,
  status: "open",
});

const WEEKLY = room("r1", "weekly-review-a1b2c3", "Weekly review");
const PLANNING = room("r2", "planning-d4e5f6", "Planning");

/** Whether the server lists Meetings as on. */
let meetOn = true;
let joins = 0;

// The frame's code loads lazily, as in the app; loading it once up front keeps every test's wait short.
beforeAll(async () => {
  await import("./frame");
});

beforeEach(() => {
  meetOn = true;
  joins = 0;
  window.history.replaceState(null, "", "/meetings");
  fakeApi(({ method, path }) => {
    if (path === "/api/modules") return { status: 200, body: { items: [{ id: "meet", name: "Meetings", enabled: meetOn }] } };
    if (path === "/api/v1/meet/status") return { status: 200, body: { enabled: true, domain: "example.org" } };
    if (path === "/api/v1/meet/rooms") return { status: 200, body: { items: [WEEKLY, PLANNING], next_cursor: null } };
    const join = /^\/api\/v1\/meet\/rooms\/([^/]+)\/join$/.exec(path);
    if (method === "POST" && join) {
      joins += 1;
      const url = `https://meet.example.org/${join[1]}?jwt=t${joins}`;
      return { status: 200, body: { url, room: join[1], moderator: true, expires_at: "2026-12-20T12:00:00Z" } };
    }
    return undefined;
  });
});

afterEach(async () => {
  await unmount();
  leaveCall();
  document.body.innerHTML = "";
});

async function go(path: string) {
  await act(async () => {
    window.history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await settle();
}

function Pages() {
  const { path } = useRouter();
  return path.startsWith("/meetings") ? <MeetingsPage /> : <p>Chat</p>;
}

function Controls() {
  const { signOut, reloadModules } = useSession();
  return (
    <>
      <button type="button" onClick={() => void signOut()}>
        Sign out
      </button>
      <button type="button" onClick={() => void reloadModules()}>
        Reload modules
      </button>
    </>
  );
}

let signInAs: (me: Me | null) => void = () => undefined;

/** The app as App.tsx lays it out: the shell with its page and the call beside it while signed in, else sign-in. */
function Signed() {
  const [me, setMe] = useState<Me | null>(ME);
  useEffect(() => {
    signInAs = setMe;
  }, []);
  if (!me) return <p>Sign in</p>;
  return (
    <SessionProvider me={me} onSignOut={() => Promise.resolve(setMe(null))}>
      <Controls />
      <main>
        <Pages />
      </main>
      <ActiveCall />
    </SessionProvider>
  );
}

async function open() {
  await render(
    <StrictMode>
      <RouterProvider>
        <ToastProvider>
          <Signed />
        </ToastProvider>
      </RouterProvider>
    </StrictMode>,
  );
  await settle();
}

/** Keeps a link's click in the test page. */
const stay = (event: Event) => event.preventDefault();

const frames = () => [...document.querySelectorAll("iframe")];
const callbar = () => document.querySelector<HTMLElement>(".meet-callbar");
const roomButton = (title: string) => [...document.querySelectorAll<HTMLButtonElement>(".meet__room")].find((node) => node.textContent?.startsWith(title)) ?? null;

/** What `find` finds, once the page has loaded it. */
async function until<T>(find: () => T | null | undefined, what: string): Promise<T> {
  for (let round = 0; round < 50; round += 1) {
    const found = find();
    if (found) return found;
    await settle(10);
  }
  throw new Error(`${what} did not show`);
}

const frameOf = (slug: string) => until(() => frames().find((node) => node.getAttribute("src")?.includes(`/${slug}?`)), `the call frame of ${slug}`);
const callView = () => until(() => document.querySelector(".meet__room-view--call"), "the call");

/** Opens room `title` in the list and starts its call; returns the call's frame. */
async function joinRoom(title: string, slug: string): Promise<HTMLIFrameElement> {
  await click(roomButton(title));
  await click(button(document.body, "Start the call"));
  return frameOf(slug);
}

describe("a call outlives the Meetings page", () => {
  it("keeps the same frame on another page with a row to go back, and Back to call shows it again", async () => {
    await open();
    const frame = await joinRoom("Weekly review", WEEKLY.slug);
    expect(frame.getAttribute("src")).toBe("https://meet.example.org/weekly-review-a1b2c3?jwt=t1#config.disableDeepLinking=true");
    expect(frame.title).toBe("Call: Weekly review");
    expect(frame.closest(".meet")).toBeNull();
    expect(document.querySelector(".meet__room-view--call .meet__stage")).not.toBeNull();
    expect(frame.closest(".meet-frame")?.hasAttribute("inert")).toBe(false);
    expect(callbar()).toBeNull();

    await go("/chat");
    expect(document.querySelector(".meet")).toBeNull();
    expect(frames()).toEqual([frame]);
    expect(frame.isConnected).toBe(true);
    expect(frame.closest(".meet-frame")?.classList.contains("meet-frame--away")).toBe(true);
    expect(frame.closest(".meet-frame")?.hasAttribute("inert")).toBe(true);
    expect(callbar()?.querySelector(".meet-callbar__text")?.textContent).toBe("In a call · Weekly review");

    await click(button(callbar() ?? document.body, "Back to call"));
    expect(window.location.pathname).toBe("/meetings");
    expect((await callView()).querySelector(".meet__title")?.textContent).toBe("Weekly review");
    expect(frames()).toEqual([frame]);
    expect(frame.closest(".meet-frame")?.classList.contains("meet-frame--away")).toBe(false);
    expect(callbar()).toBeNull();
  });

  it("turns an open Meetings page back to the call, and Leave in the row ends it", async () => {
    await open();
    const frame = await joinRoom("Weekly review", WEEKLY.slug);
    await click(roomButton("Planning"));
    expect(document.querySelector(".meet__room-view--call")).toBeNull();
    expect(callbar()?.textContent).toContain("In a call · Weekly review");

    await click(button(callbar() ?? document.body, "Back to call"));
    expect(window.location.pathname).toBe("/meetings");
    expect(document.querySelector(".meet__room-view--call .meet__title")?.textContent).toBe("Weekly review");
    expect(frames()).toEqual([frame]);

    await go("/chat");
    await click(button(callbar() ?? document.body, "Leave"));
    expect(frames()).toEqual([]);
    expect(callbar()).toBeNull();
    expect(callState().call).toBeNull();
  });

  it("replaces the call when another room is joined, and the call's own Leave ends it", async () => {
    await open();
    await joinRoom("Weekly review", WEEKLY.slug);
    const next = await joinRoom("Planning", PLANNING.slug);
    expect(frames()).toEqual([next]);
    expect(next.getAttribute("src")).toBe("https://meet.example.org/planning-d4e5f6?jwt=t2#config.disableDeepLinking=true");
    expect(document.querySelector(".meet__room-view--call .meet__title")?.textContent).toBe("Planning");
    expect(callbar()).toBeNull();

    await click(button(document.querySelector(".meet__call-actions") ?? document.body, "Leave"));
    expect(frames()).toEqual([]);
    expect(document.querySelector(".meet__room-view--call")).toBeNull();
  });

  it("ends the call when Open in a new window takes it out of the app", async () => {
    await open();
    await joinRoom("Weekly review", WEEKLY.slug);
    window.addEventListener("click", stay, { capture: true });
    try {
      await click(document.querySelector(".meet__call-actions a"));
    } finally {
      window.removeEventListener("click", stay, { capture: true });
    }
    expect(frames()).toEqual([]);
    expect(callState().call).toBeNull();
  });

  it("joins the room a ?join= link names, as before", async () => {
    window.history.replaceState(null, "", "/meetings?join=planning-d4e5f6");
    await open();
    const frame = await frameOf(PLANNING.slug);
    expect(frame.getAttribute("src")).toMatch(/^https:\/\/meet\.example\.org\/planning-d4e5f6\?jwt=t\d#config\.disableDeepLinking=true$/);
    expect(frames()).toHaveLength(1);
    expect(window.location.search).toBe("");
    expect(document.querySelector(".meet__room-view--call .meet__title")?.textContent).toBe("Planning");
  });
});

describe("the call ends with the session", () => {
  it("ends on sign-out and stays gone after signing in again", async () => {
    await open();
    await joinRoom("Weekly review", WEEKLY.slug);
    await go("/chat");
    await click(button(document.body, "Sign out"));
    expect(document.body.textContent).toContain("Sign in");
    expect(frames()).toEqual([]);
    expect(callState().call).toBeNull();

    await act(async () => signInAs(ME));
    await settle();
    expect(frames()).toEqual([]);
    expect(callbar()).toBeNull();
    await go("/meetings");
    await until(() => roomButton("Weekly review"), "the rooms");
    expect(document.querySelector(".meet__room-view--call")).toBeNull();
    expect(frames()).toEqual([]);
  });

  it("ends when another person signs in, and when the signed-in view goes away", async () => {
    await open();
    await joinRoom("Weekly review", WEEKLY.slug);
    await act(async () => signInAs(LIN));
    await settle();
    expect(frames()).toEqual([]);
    expect(callState().call).toBeNull();

    await act(async () => signInAs(ME));
    await settle();
    await joinRoom("Weekly review", WEEKLY.slug);
    await act(async () => signInAs(null));
    await settle();
    expect(frames()).toEqual([]);
    expect(callState().call).toBeNull();
  });

  it("shows nothing and ends the call once Meetings is turned off", async () => {
    await open();
    await joinRoom("Weekly review", WEEKLY.slug);
    meetOn = false;
    await click(button(document.body, "Reload modules"));
    await settle();
    expect(frames()).toEqual([]);
    expect(callbar()).toBeNull();
    expect(callState().call).toBeNull();
  });
});

describe("clipFor", () => {
  const stage = { left: 100, top: 100, right: 500, bottom: 400 };
  it("shows the whole stage when it is all in view", () => {
    expect(clipFor(stage, { left: 0, top: 0, right: 1280, bottom: 800 })).toBe("inset(0px 0px 0px 0px)");
  });
  it("cuts off what a scrolling parent hides", () => {
    expect(clipFor(stage, { left: 0, top: 160, right: 450, bottom: 350 })).toBe("inset(60px 50px 50px 0px)");
  });
  it("hides it all when none of it is in view", () => {
    expect(clipFor(stage, { left: 0, top: 500, right: 1280, bottom: 800 })).toBe("inset(50%)");
  });
});
