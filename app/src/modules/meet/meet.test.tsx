// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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

beforeEach(() => sessionStorage.clear());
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
