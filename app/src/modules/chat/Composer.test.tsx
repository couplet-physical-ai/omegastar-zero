// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { click, fakeApi, fieldError, render, settle, storedDrafts, type, unmount } from "../../ui/form/testing";
import { Composer } from "./Composer";
import { refused, stubScreen } from "./testing";
import type { SendTarget } from "./useChat";
import { chatFailure, zulip } from "./zulip";

const send = (target: SendTarget, content: string) =>
  zulip.post("/messages", { type: "stream", to: target.kind === "channel" ? target.streamId : 0, topic: target.kind === "channel" ? target.topic : "", content }).then(
    () => undefined,
    (error: unknown) => Promise.reject(chatFailure(error)),
  );

const text = () => document.querySelector('textarea[name="content"]') as HTMLTextAreaElement;
const topic = () => document.querySelector('input[name="topic"]') as HTMLInputElement;
const sendButton = () => document.querySelector('[aria-label="Send"]');

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** Presses Enter in the message box, with Ctrl when asked. */
const pressEnter = (ctrlKey = false) =>
  act(async () => {
    text().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey, bubbles: true, cancelable: true }));
  });

describe("Message composer", () => {
  const composer = (
    <Composer
      draftKey="channel:1"
      placeholder="Message #general"
      topicField={{ streamId: 1, initial: "" }}
      target={null}
      users={[]}
      me={1}
      realmEmoji={{}}
      rewrite={{}}
      typingText=""
      onSend={send}
      onTyping={() => undefined}
      onUpload={() => Promise.resolve("")}
    />
  );

  it("keeps the unsent text through a failed send and a reload, shows the server's reason on its field, and clears it once sent", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/chat/messages") {
        attempt += 1;
        return attempt === 1 ? refused("Invalid character in topic", "topic") : { status: 200, body: { result: "success", id: 42 } };
      }
      if (path === "/api/v1/chat/typing") return { status: 200, body: { result: "success" } };
      return undefined;
    });
    await render(composer);
    expect(text().getAttribute("aria-required")).toBe("true");
    expect(topic().hasAttribute("aria-required")).toBe(false);
    await type(topic(), "Plans");
    await type(text(), "See you at 10");
    await click(sendButton());
    await settle();

    expect(fieldError(topic())).toBe("Invalid character in topic.");
    expect(text().value).toBe("See you at 10");
    expect(storedDrafts()).toContain("See you at 10");

    await unmount();
    await render(composer);
    expect(text().value).toBe("See you at 10");
    expect(topic().value).toBe("Plans");
    expect(document.body.textContent).not.toContain("Your unsaved entries are back.");

    await click(sendButton());
    await settle();
    const sent = calls.filter((call) => call.path === "/api/v1/chat/messages").map((call) => call.body);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "stream", to: 1, topic: "Plans", content: "See you at 10" });
    expect(text().value).toBe("");
    expect(topic().value).toBe("Plans");
    expect(storedDrafts()).toBe("");
  });

  it("checks the message length on the page before it sends", async () => {
    const calls = fakeApi(() => ({ status: 200, body: { result: "success" } }));
    await render(composer);
    await type(text(), "x".repeat(10_001));
    await click(sendButton());
    await settle();
    expect(fieldError(text())).toBe("Message can be at most 10000 characters.");
    expect(calls.some((call) => call.path === "/api/v1/chat/messages")).toBe(false);
  });

  it("sends on Enter with a keyboard; on a touch screen Return adds a line and only Send or Ctrl+Enter sends", async () => {
    const messages = () => calls.filter((call) => call.path === "/api/v1/chat/messages");
    const calls = fakeApi(() => ({ status: 200, body: { result: "success", id: 7 } }));
    await render(composer);
    expect(text().getAttribute("enterkeyhint")).toBe("send");
    await type(text(), "From a laptop");
    await pressEnter();
    await settle();
    expect(messages()).toHaveLength(1);
    await unmount();

    stubScreen({ phone: true, touch: true });
    await render(composer);
    expect(text().getAttribute("enterkeyhint")).toBe("enter");
    await type(text(), "From a phone");
    await pressEnter();
    await settle();
    expect(messages()).toHaveLength(1);
    await pressEnter(true);
    await settle();
    expect(messages()).toHaveLength(2);
  });

  it("keeps the formatting buttons behind one button on a phone", async () => {
    stubScreen({ phone: true, touch: true });
    await render(composer);
    const toggle = document.querySelector('button[aria-label="Formatting"]');
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    await click(toggle);
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".chat-composer")?.classList.contains("formatting")).toBe(true);
  });
});
