// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { click, fakeApi, fieldError, render, settle, storedDrafts, submit, type, unmount } from "../../ui/form/testing";
import { MessageItem, type MessageActions } from "./MessageItem";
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
