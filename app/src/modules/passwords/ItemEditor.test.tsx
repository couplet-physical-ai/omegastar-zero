// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PermissionsProvider } from "../../ui";
import { button, choose, click, fieldError, render, storedDrafts, settle, submit, type, unmarkedFields, unmount } from "../../ui/form/testing";
import { VaultError } from "./bitwarden";
import { ItemEditor } from "./ItemEditor";
import { emptyItem, type Item } from "./vault";

const field = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement;
const dialog = () => document.querySelector("dialog") as HTMLElement;

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("the vault item editor", () => {
  it("keeps every entry when the vault refuses, says why, and never stores the password or the notes", async () => {
    const saved: Item[] = [];
    let refuse = true;
    const editor = () => (
      <ItemEditor
        item={emptyItem("login", null)}
        collections={[]}
        onClose={() => undefined}
        onSave={async (item) => {
          if (refuse) throw new VaultError(400, "The vault is read-only right now");
          saved.push(item);
        }}
      />
    );
    await render(editor());
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement).toBe(field("kind"));
    expect(field("password").getAttribute("aria-required")).toBeNull();
    await type(field("name"), "Router admin");
    await type(field("username"), "ops");
    await type(field("password"), "Kq7-vane-tulip-42");
    await type(field("websites"), "https://router.example.com\n\nhttps://backup.example.com ");
    await type(field("notes"), "recovery phrase: lantern orbit");
    await submit(field("name"));

    expect(dialog().textContent).toContain("The vault is read-only right now.");
    expect(field("name").value).toBe("Router admin");
    expect(field("password").value).toBe("Kq7-vane-tulip-42");
    expect(field("notes").value).toBe("recovery phrase: lantern orbit");
    expect(storedDrafts()).toContain("Router admin");
    expect(storedDrafts()).toContain("router.example.com");
    expect(storedDrafts()).not.toContain("Kq7-vane-tulip-42");
    expect(storedDrafts()).not.toContain("lantern orbit");

    await unmount();
    document.body.innerHTML = "";
    await render(editor());
    expect(field("name").value).toBe("Router admin");
    expect(field("username").value).toBe("ops");
    expect(field("password").value).toBe("");
    expect(field("notes").value).toBe("");

    refuse = false;
    await type(field("password"), "Kq7-vane-tulip-42");
    await click(button(dialog(), "Save"));
    await settle();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: "Router admin", username: "ops", password: "Kq7-vane-tulip-42", uris: ["https://router.example.com", "https://backup.example.com"] });
    expect(storedDrafts()).toBe("");
  });

  it("asks for a name before it saves", async () => {
    const saved: Item[] = [];
    await render(<ItemEditor item={emptyItem("login", null)} collections={[]} onClose={() => undefined} onSave={async (item) => void saved.push(item)} />);
    await type(field("username"), "ops");
    await submit(field("username"));
    expect(fieldError(field("name"))).toBe("Name is required.");
    expect(saved).toEqual([]);
  });

  it("ends a shared item's collection list with Add new collection for people who manage Shared", async () => {
    const item = { ...emptyItem("login", "org1"), collectionIds: ["c1"] };
    await render(
      <PermissionsProvider can={(permission) => permission === "passwords:admin"}>
        <ItemEditor
          item={item}
          collections={[{ id: "c1", organizationId: "org1", name: "General" }]}
          onClose={() => undefined}
          onSave={async () => undefined}
          createCollection={async (organizationId, name) => ({ id: "c2", organizationId, name })}
        />
      </PermissionsProvider>,
    );
    const options = [...(field("collectionId") as unknown as HTMLSelectElement).options].map((option) => option.textContent);
    expect(options).toEqual(["General", "Add new collection…"]);
    expect(unmarkedFields(document.body)).toEqual([]);

    await choose(field("collectionId"), "\u0000create");
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(2);
    expect(unmarkedFields(document.body)).toEqual([]);
    expect(document.activeElement?.getAttribute("name")).toBe("name");
  });
});
