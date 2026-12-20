// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { render, unmount } from "../../ui/form/testing";
import { ChatHeader } from "./index";
import { initialState } from "./reducer";
import { Sidebar } from "./Sidebar";

const none = () => undefined;
const css = readFileSync("src/modules/chat/chat.css", "utf8");

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("the Chat header", () => {
  it("is the shared page header, the connection state in its actions only while the link is down", async () => {
    await render(<ChatHeader status="reconnecting" />);
    expect(document.querySelector(".ui-page-header h1.ui-page-header__title")?.textContent).toBe("Chat");
    expect(document.querySelector(".ui-page-header__actions .chat-link-status")?.textContent?.trim()).toBe("Reconnecting");
    await unmount();

    await render(<ChatHeader status="live" />);
    expect(document.querySelector(".ui-page-header__title")?.textContent).toBe("Chat");
    expect(document.querySelector(".ui-page-header__actions")).toBeNull();
  });

  it("leaves the conversation list without a title of its own", async () => {
    await render(
      <PermissionsProvider can={() => true}>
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
          onArchived={none}
          onNewDm={none}
          onToggleMute={none}
          onEditProfile={none}
          onProfile={none}
        />
      </PermissionsProvider>,
    );
    expect(document.querySelector("h1")).toBeNull();
  });

  it("heads the list on a phone and steps aside for an open conversation", () => {
    const phone = css.slice(css.indexOf("/* Phones: one pane at a time"));
    expect(phone).toMatch(/\.content\[data-path\^="\/chat\/"\] > \.ui-page-header \{\s*display: none;/);
  });
});
