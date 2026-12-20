// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { button, click, fakeApi, fieldError, render, settle, storedDrafts, submit, type, unmount } from "../../ui/form/testing";
import { MessageItem, type MessageActions, canEditByTime } from "./MessageItem";
import { refused } from "./testing";
import { chatFailure, type Message, zulip } from "./zulip";

const MESSAGE: Message = {
  id: 5,
  sender_id: 1,
  sender_full_name: "Lin Wu",
  content: "<p>old text</p>",
  timestamp: 1_765_900_000,
  type: "stream",
  stream_id: 1,
  subject: "Plans",
  display_recipient: "general",
  reactions: [],
  flags: [],
};

const noop = () => undefined;

const ACTIONS: MessageActions = {
  react: noop,
  openThread: noop,
  edit: (id, content) => zulip.patch(`/messages/${id}`, { content }).then(noop, (error: unknown) => Promise.reject(chatFailure(error))),
  rawContent: () => Promise.resolve("old text"),
  askDelete: noop,
  showProfile: noop,
  navigate: noop,
};

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Edit a message", () => {
  it("keeps the edit when the save fails, shows the reason under it, and closes once saved", async () => {
    let attempt = 0;
    fakeApi(({ method, path }) => {
      if (method === "PATCH" && path === "/api/v1/chat/messages/5") {
        attempt += 1;
        return attempt === 1 ? refused("Message too long", "content") : { status: 200, body: { result: "success" } };
      }
      return undefined;
    });
    const host = await render(<MessageItem message={MESSAGE} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} />);
    await click(host.querySelector('button[aria-label="Edit message"]'));
    await settle();
    const box = () => host.querySelector('textarea[name="content"]') as HTMLTextAreaElement;
    expect(box().value).toBe("old text");
    expect(box().getAttribute("aria-required")).toBe("true");
    await type(box(), "new text");
    await submit(box());
    expect(fieldError(box())).toBe("Message too long.");
    expect(box().value).toBe("new text");
    expect(storedDrafts()).toContain("new text");

    await submit(box());
    expect(box()).toBeNull();
    expect(storedDrafts()).toBe("");
  });

  it("asks for some text instead of saving an empty message", async () => {
    const calls = fakeApi(() => ({ status: 200, body: { result: "success" } }));
    const host = await render(<MessageItem message={MESSAGE} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} />);
    await click(host.querySelector('button[aria-label="Edit message"]'));
    await settle();
    const box = host.querySelector('textarea[name="content"]') as HTMLTextAreaElement;
    await type(box, "  ");
    await submit(box);
    expect(fieldError(box)).toBe("Write the message, or delete it instead.");
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});

const sheet = () => document.querySelector("dialog[open]");

/** Touch and hold on the message, as a finger does: pointer down, wait, pointer up. */
async function hold(target: Element, moveBy = 0) {
  const at = { bubbles: true, pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 40, clientY: 40 };
  await act(async () => target.dispatchEvent(new PointerEvent("pointerdown", at)));
  if (moveBy) await act(async () => target.dispatchEvent(new PointerEvent("pointermove", { ...at, clientY: 40 + moveBy })));
  await settle(500);
  await act(async () => target.dispatchEvent(new PointerEvent("pointerup", at)));
}

describe("Message actions on a touch screen", () => {
  it("opens the actions in a sheet on a long press: react, copy, edit and delete your own message", async () => {
    const reacted: string[] = [];
    const deleted: number[] = [];
    const actions: MessageActions = { ...ACTIONS, react: (_m, name) => reacted.push(name), askDelete: (m) => deleted.push(m.id) };
    const host = await render(<MessageItem message={MESSAGE} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={actions} />);
    const message = host.querySelector(".chat-msg") as HTMLElement;

    await hold(message, 30);
    expect(document.querySelector("dialog[open]")).toBeNull();

    await hold(message);
    expect(sheet()?.textContent).toContain("Your message");
    expect([...(sheet()?.querySelectorAll(".chat-sheet-action") ?? [])].map((b) => b.textContent)).toEqual([
      "Add reaction",
      "Reply in thread",
      "Copy text",
      "Edit message",
      "Delete message",
    ]);
    await click(sheet()?.querySelector('button[aria-label="React with :+1:"]') ?? null);
    expect(reacted).toEqual(["+1"]);
    expect(sheet()).toBeNull();

    await hold(message);
    await click(button(sheet() as HTMLElement, "Delete message"));
    expect(deleted).toEqual([5]);

    await hold(message);
    await click(button(sheet() as HTMLElement, "Edit message"));
    await settle();
    expect((host.querySelector('textarea[name="content"]') as HTMLTextAreaElement).value).toBe("old text");
  });

  it("offers only react, thread and copy on someone else's message", async () => {
    const host = await render(<MessageItem message={MESSAGE} grouped={false} me={2} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} />);
    await hold(host.querySelector(".chat-msg") as HTMLElement);
    expect(sheet()?.textContent).toContain("Message from Lin Wu");
    expect([...(sheet()?.querySelectorAll(".chat-sheet-action") ?? [])].map((b) => b.textContent)).toEqual(["Add reaction", "Reply in thread", "Copy text"]);
  });
});

const now = () => Math.floor(Date.now() / 1000);
const editButton = (host: HTMLElement) => host.querySelector('button[aria-label="Edit message"]');

describe("Edit inside the realm's time limit", () => {
  it("allows an edit up to the limit and refuses one past it; no limit allows any age", () => {
    expect(canEditByTime(1000, 1600, 600)).toBe(true);
    expect(canEditByTime(1000, 1601, 600)).toBe(false);
    expect(canEditByTime(1000, 1_000_000, null)).toBe(true);
    expect(canEditByTime(1000, 1_000_000, undefined)).toBe(true);
    expect(canEditByTime(1000, 1_000_000, 0)).toBe(true);
  });

  const limited = { allowed: true, limitSeconds: 600 };

  it("shows Edit on your recent message and hides it on one older than the limit, keeping Delete", async () => {
    const recent = { ...MESSAGE, timestamp: now() - 60 };
    let host = await render(<MessageItem message={recent} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} editPolicy={limited} />);
    expect(editButton(host)).not.toBeNull();
    await unmount();

    const old = { ...MESSAGE, timestamp: now() - 3600 };
    host = await render(<MessageItem message={old} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} editPolicy={limited} />);
    expect(editButton(host)).toBeNull();
    expect(host.querySelector('button[aria-label="Delete message"]')).not.toBeNull();
    await hold(host.querySelector(".chat-msg") as HTMLElement);
    expect([...(sheet()?.querySelectorAll(".chat-sheet-action") ?? [])].map((b) => b.textContent)).toEqual(["Add reaction", "Reply in thread", "Copy text", "Delete message"]);
  });

  it("hides Edit everywhere when the realm turns editing off", async () => {
    const recent = { ...MESSAGE, timestamp: now() };
    const host = await render(
      <MessageItem message={recent} grouped={false} me={1} users={{}} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} editPolicy={{ allowed: false, limitSeconds: null }} />,
    );
    expect(editButton(host)).toBeNull();
  });
});

describe("Sender avatar", () => {
  it("names the sender in the avatar button, even when the user list has no name", async () => {
    const users = { 1: { user_id: 1, full_name: "", avatar_url: null } } as unknown as Parameters<typeof MessageItem>[0]["users"];
    const host = await render(<MessageItem message={MESSAGE} grouped={false} me={2} users={users} realmEmoji={{}} rewrite={{}} inThread={false} actions={ACTIONS} />);
    const avatar = host.querySelector(".chat-msg-gutter button");
    expect(avatar?.textContent?.replace(/\s+/g, " ").trim().startsWith("Profile of Lin Wu")).toBe(true);
  });
});
