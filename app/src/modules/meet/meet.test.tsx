// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import { forgetGates } from "../../shell/gate";
import { RouterProvider } from "../../shell/router";
import { SessionProvider, type Me } from "../../shell/session";
import { button, click, fakeApi, fieldError, invalid, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import MeetingsPage from "./index";

const ME: Me = { id: "me", email: "me@example.org", name: "Me", roles: ["member"], permissions: ["meet:write"], photo_url: null };

const ROOM = {
  id: "r1",
  slug: "weekly-review-a1b2c3",
  title: "Weekly review",
  created_by: "me",
  guests_allowed: false,
  starts_at: null,
  ends_at: null,
  created_at: "2026-12-16T10:00:00Z",
  updated_at: "2026-12-16T10:00:00Z",
  link: null,
  participants: null,
  status: "open",
};

function lists(path: string) {
  if (path === "/api/v1/meet/status") return { status: 200, body: { enabled: true, domain: "example.org" } };
  if (path === "/api/v1/meet/rooms") return { status: 200, body: { items: [], next_cursor: null } };
  if (path === "/api/modules") return { status: 200, body: { items: [] } };
  return undefined;
}

const title = () => document.querySelector('dialog [name="title"]') as HTMLInputElement;

async function openStart() {
  const host = await render(
    <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
      <MeetingsPage />
    </SessionProvider>,
  );
  await settle();
  await click(button(host, "Start meeting"));
  return host;
}

beforeEach(() => {
  sessionStorage.clear();
  forgetGates();
});
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Start a meeting", () => {
  it("keeps the title and choices when the server turns it down, shows why on the field, and Try again sends them", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/meet/rooms") {
        attempt += 1;
        if (attempt === 1) return invalid("invalid_title", "the title was not accepted", { title: "the title must be 1 to 200 characters" });
        return { status: 201, body: ROOM };
      }
      return lists(path);
    });
    await openStart();
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(title());
    expect(title().getAttribute("aria-required")).toBe("true");
    await type(title(), "Weekly review");
    await click(document.querySelector('dialog [role="switch"]'));
    await submit(title());

    expect(fieldError(title())).toBe("The title must be 1 to 200 characters.");
    expect(title().value).toBe("Weekly review");
    expect(document.querySelector('dialog [role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(storedDrafts()).toContain("Weekly review");

    await submit(title());
    const sent = calls.filter((call) => call.method === "POST" && call.path === "/api/v1/meet/rooms").map((call) => call.body);
    expect(sent).toEqual([
      { title: "Weekly review", guests_allowed: false },
      { title: "Weekly review", guests_allowed: false },
    ]);
    expect(storedDrafts()).toBe("");
  });

  it("checks the title on the page before it sends anything, and a closed dialog opens filled", async () => {
    const calls = fakeApi(({ path }) => lists(path));
    const host = await openStart();
    await submit(title());
    expect(fieldError(title())).toBe("Title is required.");
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await type(title(), "Planning");
    await click(document.querySelector('dialog [aria-label="Close"]'));
    await click(button(host, "Start meeting"));
    expect(title().value).toBe("Planning");
  });

  it("shows a schedule the server turns down on Starts", async () => {
    fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/meet/rooms") return invalid("invalid_schedule", "the schedule was not accepted", { ends_at: "End after the start" });
      return lists(path);
    });
    await openStart();
    await type(title(), "Planning");
    await type(document.querySelector('dialog [name="when"]'), "2026-12-17T09:30");
    await submit(title());
    expect(fieldError(document.querySelector('dialog [name="when"]'))).toBe("End after the start.");
  });
});

const ADMIN: Me = { ...ME, roles: ["admin"] };

/** The meetings page for `me`, once its first reads have answered. */
async function page(me: Me) {
  const host = await render(
    <RouterProvider>
      <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
        <MeetingsPage />
      </SessionProvider>
    </RouterProvider>,
  );
  await settle();
  return host;
}

describe("when meetings cannot open", () => {

  it("says Meetings is not installed yet without a domain: Set up a domain for admins, who to ask for members", async () => {
    fakeApi(({ path }) => (path === "/api/v1/meet/status" ? { status: 200, body: { enabled: false, domain: null } } : lists(path)));
    const host = await page(ADMIN);
    expect(host.querySelector(".ui-page-header__title")?.textContent).toBe("Meetings");
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("Meetings is not installed yet");
    expect(button(host, "Set up a domain")).not.toBeNull();
    expect(host.textContent).not.toContain("Ask an admin");
    await unmount();
    document.body.innerHTML = "";

    const member = await page(ME);
    expect(member.querySelector(".ui-state h2")?.textContent).toBe("Meetings is not installed yet");
    expect(member.textContent).toContain("Ask an admin to install it.");
    expect(member.querySelector("button")).toBeNull();
  });

  it("lets an admin turn meetings on, and tells a member who to ask", async () => {
    const calls = fakeApi(({ method, path }) => {
      if (path === "/api/v1/meet/status") return { status: 200, body: { enabled: false, domain: "example.org" } };
      if (method === "POST" && path === "/api/v1/meet/enable") return { status: 200, body: {} };
      return lists(path);
    });
    const host = await page(ADMIN);
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("Meetings is turned off");
    await click(button(host, "Turn Meetings on"));
    expect(calls.some((call) => call.method === "POST" && call.path === "/api/v1/meet/enable")).toBe(true);
    await unmount();
    document.body.innerHTML = "";

    const member = await page(ME);
    expect(member.textContent).toContain("Ask an admin to turn it on.");
    expect(member.querySelector("button")).toBeNull();
  });

  it("tells a person without meetings access who to ask", async () => {
    fakeApi(({ path }) => (path === "/api/v1/meet/status" ? { status: 403, body: { error: { code: "forbidden", message: "no" } } } : lists(path)));
    const host = await page(ME);
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("You have no access to Meetings yet");
    expect(host.textContent).toContain("Ask an admin to give you Meetings access in Access.");
  });
});

/** Answers like `lists`, but holds the status until `open`, then answers it with `status`; records each path. */
function holdStatus(status: { status: number; body: unknown }) {
  const asked: string[] = [];
  const gate: { open: () => void } = { open: () => undefined };
  const held = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  const encoder = new TextEncoder();
  useTransport({
    ...webTransport,
    request: async (_method, path) => {
      const bare = path.split("?")[0] ?? path;
      asked.push(bare);
      const reply = bare === "/api/v1/meet/status" ? (await held, status) : (lists(bare) ?? { status: 404, body: { error: { code: "not_found", message: "no" } } });
      return { status: reply.status, contentType: "application/json", body: encoder.encode(JSON.stringify(reply.body)) };
    },
  });
  return { asked, open: () => settleAfter(gate.open) };
}

async function settleAfter(work: () => void) {
  work();
  await settle();
  await settle();
}

async function firstVisit() {
  fakeApi(({ path }) => lists(path));
  await page(ME);
  await unmount();
  document.body.innerHTML = "";
}

describe("a first visit", () => {
  it("asks for the rooms beside the status, and lists them from that one request", async () => {
    const held = holdStatus({ status: 200, body: { enabled: true, domain: "example.org" } });
    const host = await page(ME);
    expect(held.asked).toContain("/api/v1/meet/rooms");
    expect(host.querySelector(".ui-spinner")).not.toBeNull();
    await held.open();
    expect(button(host, "Start meeting")).not.toBeNull();
    expect(held.asked.filter((path) => path === "/api/v1/meet/rooms")).toHaveLength(1);
  });
});

describe("a second visit in the session", () => {
  it("shows the rooms at once and asks for them while the status is asked again", async () => {
    await firstVisit();
    const held = holdStatus({ status: 200, body: { enabled: true, domain: "example.org" } });
    const host = await page(ME);
    expect(held.asked).toContain("/api/v1/meet/status");
    expect(held.asked).toContain("/api/v1/meet/rooms");
    expect(host.querySelector(".ui-spinner")).toBeNull();
    expect(button(host, "Start meeting")).not.toBeNull();
    await held.open();
    expect(button(host, "Start meeting")).not.toBeNull();
  });

  it("switches to the no-access page when the status now refuses", async () => {
    await firstVisit();
    const held = holdStatus({ status: 403, body: { error: { code: "forbidden", message: "no" } } });
    const host = await page(ME);
    await held.open();
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("You have no access to Meetings yet");
  });

  it("switches to the turned-off page when the status now says so", async () => {
    await firstVisit();
    const held = holdStatus({ status: 200, body: { enabled: false, domain: "example.org" } });
    const host = await page(ME);
    await held.open();
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("Meetings is turned off");
  });

  it("lands on no access after the grant is revoked, without showing the last visit's rooms", async () => {
    fakeApi(({ path }) => (path.startsWith("/api/v1/meet/rooms") ? { status: 200, body: { items: [ROOM], next_cursor: null } } : lists(path.split("?")[0] ?? path)));
    const first = await page(ME);
    expect(first.textContent).toContain("Weekly review");
    await unmount();
    document.body.innerHTML = "";
    // The grant is gone: every Meetings call now answers 403.
    fakeApi(({ path }) => (path.startsWith("/api/v1/meet/") ? { status: 403, body: { error: { code: "forbidden", message: "no" } } } : lists(path)));
    let seen = false;
    const observer = new MutationObserver(() => {
      if (document.body.textContent?.includes("Weekly review")) seen = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const host = await page(ME);
    await settle();
    observer.disconnect();
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("You have no access to Meetings yet");
    expect(seen).toBe(false);
  });

  it("switches to the not-installed page when the status now has no domain", async () => {
    await firstVisit();
    const held = holdStatus({ status: 200, body: { enabled: false, domain: null } });
    const host = await page(ME);
    await held.open();
    expect(host.querySelector(".ui-state h2")?.textContent).toBe("Meetings is not installed yet");
  });
});

describe("the Meetings header", () => {
  it("titles the list with the shared page header, Start meeting in its actions", async () => {
    fakeApi(({ path }) => lists(path));
    const host = await render(
      <SessionProvider me={ME} onSignOut={() => Promise.resolve()}>
        <MeetingsPage />
      </SessionProvider>,
    );
    await settle();
    expect(host.querySelector(".meet > .ui-page-header h1.ui-page-header__title")?.textContent).toBe("Meetings");
    expect(host.querySelector(".meet > .ui-page-header .ui-page-header__actions")?.textContent).toContain("Start meeting");
    expect(host.querySelectorAll("h1")).toHaveLength(1);
  });
});
