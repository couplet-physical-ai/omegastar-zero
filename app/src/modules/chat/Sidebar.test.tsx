// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, click, render, unmount } from "../../ui/form/testing";
import { initialState } from "./reducer";
import { Sidebar } from "./Sidebar";
import { stubScreen } from "./testing";

const none = () => undefined;

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Channels menu", () => {
  it("offers Archived channels to chat admins only", async () => {
    let opened = 0;
    const sidebar = (
      <Sidebar
        state={initialState}
        counts={{ channels: {}, topics: {}, dms: {}, mentions: {} }}
        current={{ kind: "search", query: "" }}
        rewrite={{}}
        emojiCode={() => undefined}
        onOpen={none}
        onSearch={none}
        onBrowse={none}
        onCreate={none}
        onArchived={() => (opened += 1)}
        onNewDm={none}
        onToggleMute={none}
        onEditProfile={none}
        onProfile={none}
      />
    );
    await render(<PermissionsProvider can={(permission) => permission === "chat:admin"}>{sidebar}</PermissionsProvider>);
    await click(document.querySelector('button[aria-label="Add channels"]'));
    await click(button(document.body, "Archived channels"));
    expect(opened).toBe(1);
    await unmount();

    await render(<PermissionsProvider can={(permission) => permission === "chat:write"}>{sidebar}</PermissionsProvider>);
    await click(document.querySelector('button[aria-label="Add channels"]'));
    expect(button(document.body, "Create a channel")).not.toBeNull();
    expect(button(document.body, "Archived channels")).toBeNull();
  });

  it("opens the same choices in a bottom sheet on a phone", async () => {
    stubScreen({ phone: true });
    let browsing = 0;
    await render(
      <PermissionsProvider can={(permission) => permission === "chat:write"}>
        <Sidebar
          state={initialState}
          counts={{ channels: {}, topics: {}, dms: {}, mentions: {} }}
          current={{ kind: "search", query: "" }}
          rewrite={{}}
          emojiCode={() => undefined}
          onOpen={none}
          onSearch={none}
          onBrowse={() => (browsing += 1)}
          onCreate={none}
          onArchived={none}
          onNewDm={none}
          onToggleMute={none}
          onEditProfile={none}
          onProfile={none}
        />
      </PermissionsProvider>,
    );
    await click(document.querySelector('button[aria-label="Add channels"]'));
    const sheet = document.querySelector("dialog.ui-sheet[open]") as HTMLElement;
    expect([...sheet.querySelectorAll(".chat-sheet-action")].map((b) => b.textContent)).toEqual(["Browse channels", "Create a channel"]);
    await click(button(sheet, "Browse channels"));
    expect(browsing).toBe(1);
    expect(document.querySelector("dialog[open]")).toBeNull();
  });
});
