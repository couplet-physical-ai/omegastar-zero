// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, click, fakeApi, fieldError, render, settle, storedDrafts, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { ArchiveChannel, ArchivedChannels, ChannelBrowser, NewChannel, NewDm, type NewStream } from "./Dialogs";
import type { ChatState } from "./reducer";
import { refused } from "./testing";
import type { ArchivedChannel } from "./zulip";

const nameField = () => document.querySelector('dialog [name="name"]') as HTMLInputElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("Archive a channel", () => {
  it("asks for the channel name, typed, before it archives, and shows a refusal in the dialog", async () => {
    let attempts = 0;
    let archived = 0;
    const archive = () => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error("Invalid channel ID")) : Promise.resolve();
    };
    await render(<ArchiveChannel name="ops" onArchive={archive} onClose={() => undefined} onArchived={() => (archived += 1)} />);
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    const go = button(dialog, "Archive channel") as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    await type(dialog.querySelector("input[name=confirm]"), "ops");
    expect(go.disabled).toBe(false);
    await submit(go);
    expect(dialog.textContent).toContain("Invalid channel ID");
    expect(archived).toBe(0);
    await submit(go);
    expect([attempts, archived]).toEqual([2, 1]);
  });
});

describe("Archived channels", () => {
  const archived: ArchivedChannel[] = [
    { stream_id: 7, name: "launch", description: "", invite_only: false },
    { stream_id: 9, name: "ops", description: "On call", invite_only: true },
  ];

  it("lists archived channels, unarchives one with no confirm, drops it from the list and refreshes the channels", async () => {
    const unarchived: number[] = [];
    let refreshed = 0;
    let attempts = 0;
    const unarchive = (id: number) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("Channel is not archived"));
      unarchived.push(id);
      return Promise.resolve();
    };
    await render(<ArchivedChannels onClose={() => undefined} onLoad={() => Promise.resolve(archived)} onUnarchive={unarchive} onUnarchived={() => (refreshed += 1)} />);
    await settle();
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    const rows = () => [...dialog.querySelectorAll(".chat-browse-list li")].map((row) => row.querySelector(".chat-browse-name")?.textContent?.trim());
    expect(rows()).toEqual(["launch", "ops"]);
    const unarchiveOps = () => dialog.querySelectorAll(".chat-browse-list li")[1]?.querySelector("button") ?? null;

    await click(unarchiveOps());
    await settle();
    expect(dialog.textContent).toContain("Channel is not archived");
    expect([unarchived, refreshed, rows()]).toEqual([[], 0, ["launch", "ops"]]);

    await click(unarchiveOps());
    await settle();
    expect(document.querySelector("dialog[open]")).toBe(dialog);
    expect([unarchived, refreshed, rows()]).toEqual([[9], 1, ["launch"]]);
    expect(dialog.textContent).not.toContain("Channel is not archived");
  });

  it("says so when no channel is archived", async () => {
    await render(<ArchivedChannels onClose={() => undefined} onLoad={() => Promise.resolve([])} onUnarchive={() => Promise.resolve()} onUnarchived={() => undefined} />);
    await settle();
    expect(document.querySelector("dialog[open]")?.textContent).toContain("No archived channels.");
  });
});

describe("Create a channel", () => {
  it("keeps the name and choices when the chat server turns it down, shows why on the field, and Try again makes it", async () => {
    let attempt = 0;
    const calls = fakeApi(({ method, path }) => {
      if (method === "POST" && path === "/api/v1/chat/users/me/subscriptions") {
        attempt += 1;
        return attempt === 1 ? refused("Invalid channel name 'ops'", "subscriptions") : { status: 200, body: { result: "success" } };
      }
      if (path === "/api/v1/chat/get_stream_id") return { status: 200, body: { result: "success", stream_id: 7 } };
      return undefined;
    });
    const created: NewStream[] = [];
    await render(<NewChannel initialText="" onCreated={(stream) => created.push(stream)} onClose={() => undefined} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(nameField());
    await type(nameField(), "ops");
    await type(document.querySelector('dialog [name="description"]'), "Operations");
    await click(document.querySelector('dialog [name="isPrivate"]'));
    await submit(nameField());

    expect(fieldError(nameField())).toBe("Invalid channel name 'ops'.");
    expect(nameField().value).toBe("ops");
    expect((document.querySelector('dialog [name="isPrivate"]') as HTMLInputElement).checked).toBe(true);
    expect(storedDrafts()).toContain("Operations");

    await submit(nameField());
    const posts = calls.filter((call) => call.method === "POST").map((call) => call.body);
    expect(posts[1]).toEqual({ subscriptions: [{ name: "ops", description: "Operations" }], invite_only: true });
    expect(created).toEqual([{ stream_id: 7, name: "ops" }]);
    expect(storedDrafts()).toBe("");
  });

  it("asks for a name before it sends anything", async () => {
    const calls = fakeApi(() => undefined);
    await render(<NewChannel initialText="" onCreated={() => undefined} onClose={() => undefined} />);
    await submit(nameField());
    expect(fieldError(nameField())).toBe("Name is required.");
    expect(calls).toHaveLength(0);
  });

  it("ends the channel list with Add new channel for people who may write to chat", async () => {
    fakeApi(() => undefined);
    const state = { streams: {}, subscriptions: {} } as unknown as ChatState;
    const browser = (
      <ChannelBrowser state={state} onClose={() => undefined} onLoad={() => Promise.resolve()} onJoin={() => Promise.resolve()} onLeave={() => Promise.resolve()} onOpen={() => undefined} />
    );
    const host = await render(<PermissionsProvider can={(permission) => permission === "chat:write"}>{browser}</PermissionsProvider>);
    await settle();
    expect(button(document.body, "Add new channel…")).not.toBeNull();
    await click(button(document.body, "Add new channel…"));
    expect(document.body.textContent).toContain("Create a channel");
    await unmount();
    host.remove();
    await render(browser);
    await settle();
    expect(button(document.body, "Add new channel…")).toBeNull();
  });
});

describe("New message", () => {
  const state = {
    me: 1,
    users: {
      1: { user_id: 1, full_name: "Lin Wu", email: "lin@example.org", is_bot: false },
      2: { user_id: 2, full_name: "Ana Ruiz", email: "ana@example.org", is_bot: false },
    },
  } as unknown as ChatState;

  it("marks the people field Required and opens the conversation with the people picked", async () => {
    fakeApi(() => undefined);
    const started: number[][] = [];
    await render(<NewDm state={state} rewrite={{}} onClose={() => undefined} onStart={(ids) => started.push(ids)} />);
    expect(unmarkedFields(document.body)).toEqual([]);
    const find = document.querySelector("dialog input.chat-bare") as HTMLInputElement;
    expect(find.labels?.[0]?.querySelector(".ui-field__mark")?.textContent).toBe("Required");
    expect(find.getAttribute("aria-required")).toBe("true");
    await click([...document.querySelectorAll("dialog .chat-people-list button")].find((item) => item.textContent?.includes("Ana Ruiz")) ?? null);
    await submit(find);
    expect(started).toEqual([[2]]);
  });
});
