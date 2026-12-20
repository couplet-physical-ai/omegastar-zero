// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";

import { Table } from "../../ui";
import { render, unmount } from "../../ui/form/testing";
import { emptyItem, type Item } from "./vault";
import { siteCell, userCell } from "./VaultView";

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

const login = (id: string, username: string, uris: string[]): Item => ({ ...emptyItem("login"), id, name: id, username, uris });

describe("the vault list on a phone", () => {
  it("leaves the Website and Username cells empty when the item has none, so their labels hide", async () => {
    const host = await render(
      <Table
        columns={[
          { key: "name", header: "Name", render: (item: Item) => item.name },
          { key: "user", header: "Username", render: userCell },
          { key: "site", header: "Website", render: siteCell },
        ]}
        rows={[login("bare", "", []), login("full", "ops", ["https://router.example.org/login"])]}
        rowKey={(item) => item.id ?? ""}
      />,
    );
    const cell = (row: number, label: string) => host.querySelectorAll("tbody tr")[row]?.querySelector(`td[data-label="${label}"]`);
    // The kit hides an empty card cell (`.ui-table--cards td:empty`), and its label with it.
    expect(cell(0, "Website")?.innerHTML).toBe("");
    expect(cell(0, "Username")?.innerHTML).toBe("");
    expect(cell(1, "Website")?.textContent).toBe("router.example.org");
    expect(cell(1, "Username")?.textContent).toBe("ops");
  });
});
